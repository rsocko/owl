from __future__ import annotations

import io
import warnings

from PIL import Image, ImageOps, UnidentifiedImageError


def normalize_uploaded_icon(data: bytes) -> bytes:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data)) as image:
                if image.format not in {"PNG", "JPEG", "WEBP"}:
                    raise ValueError("Choose a PNG, JPEG, or WebP image.")
                if getattr(image, "n_frames", 1) != 1:
                    raise ValueError("Animated images are not supported.")
                if image.width * image.height > 4_000_000:
                    raise ValueError("Image dimensions exceed the 4-megapixel limit.")
                image.load()
                normalized = ImageOps.exif_transpose(image).convert("RGBA")
                normalized.thumbnail((512, 512))
                output = io.BytesIO()
                normalized.save(output, format="PNG", optimize=True)
                return output.getvalue()
    except (
        UnidentifiedImageError,
        OSError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ) as exc:
        raise ValueError("The uploaded image is invalid or too large to decode.") from exc
