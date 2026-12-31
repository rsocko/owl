"""Bounded, read-only candidate discovery for investigations."""

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, field_validator

from doc_intelligence_hub.core.paperless.client import PaperlessClient

MAX_CANDIDATES = 50


class DiscoveryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(min_length=1, max_length=2000)
    limit: Annotated[int, Field(strict=True, ge=1, le=MAX_CANDIDATES)] = 20

    @field_validator("query")
    @classmethod
    def query_not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Search query must not be blank")
        return value


class Candidate(BaseModel):
    id: Annotated[int, Field(strict=True, gt=0)]
    title: str
    created: str | None = None


class DiscoveryResult(BaseModel):
    candidates: list[Candidate]
    limited: bool


async def discover_candidates(
    client: PaperlessClient, request: DiscoveryRequest
) -> DiscoveryResult:
    """Search Paperless locally and return only bounded candidate metadata."""
    documents = await client.list_documents(query=request.query, limit=request.limit + 1)
    if not isinstance(documents, list) or any(
        not isinstance(document, dict) for document in documents
    ):
        raise ValueError("Invalid Paperless search response")
    candidates = [
        Candidate(
            id=document.get("id"),
            title=document.get("title") or f"Document #{document.get('id')}",
            created=document.get("created"),
        )
        for document in documents[: request.limit]
    ]
    return DiscoveryResult(candidates=candidates, limited=len(documents) > request.limit)
