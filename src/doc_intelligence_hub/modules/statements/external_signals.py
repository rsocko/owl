from __future__ import annotations

from typing import Literal
from urllib.parse import quote

import httpx
from pydantic import BaseModel, StrictBool, ValidationError, model_validator

from doc_intelligence_hub.modules.statements.correspondent_models import (
    DocumentExpectationSignalsV1,
)


class ConnectorHealth(BaseModel):
    contractVersion: Literal["1.0", "1.1"]
    status: Literal["ok", "degraded"]
    mode: Literal["demo", "live"]
    reachable: StrictBool
    authenticated: StrictBool
    authState: Literal["unauthenticated", "connected", "expired", "degraded"]

    @model_validator(mode="after")
    def consistent_authentication(self) -> ConnectorHealth:
        if self.authenticated != (self.authState == "connected"):
            raise ValueError("Inconsistent connector authentication state")
        return self


class DocumentExpectationSignalsClient:
    """Pull the bounded, policy-safe Tyrion projection."""

    def __init__(
        self,
        base_url: str,
        *,
        api_token: str | None = None,
        verify_ssl: bool = True,
        timeout_seconds: int = 30,
    ) -> None:
        headers = {"Authorization": "Bearer " + api_token} if api_token else {}
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers=headers,
            verify=verify_ssl,
            timeout=timeout_seconds,
        )

    async def fetch(
        self,
        source_generation: str,
    ) -> DocumentExpectationSignalsV1:
        generation = quote(source_generation, safe="")
        response = await self._client.get(
            f"/api/connector/v1/document-expectation-signals/{generation}",
        )
        response.raise_for_status()
        snapshot = DocumentExpectationSignalsV1.model_validate(response.json())
        if snapshot.source_generation != source_generation:
            raise ValueError("External signal response sourceGeneration did not match the request")
        return snapshot

    async def fetch_latest(self) -> DocumentExpectationSignalsV1:
        response = await self._client.get(
            "/api/connector/v1/document-expectation-signals",
        )
        response.raise_for_status()
        return DocumentExpectationSignalsV1.model_validate(response.json())

    async def check_health(self) -> ConnectorHealth | None:
        response = await self._client.get("/api/connector/v1/health")
        response.raise_for_status()
        try:
            return ConnectorHealth.model_validate(response.json())
        except (ValueError, ValidationError):
            return None

    async def close(self) -> None:
        await self._client.aclose()
