"""Store and serve private raster attachments for local task descriptions."""
import re
import uuid
import hashlib
from pathlib import Path
from django.conf import settings
from rest_framework.exceptions import ValidationError
from django.core.files import File
from types import SimpleNamespace
from notetaker.models import AppSetting

IMAGE_TYPES = {"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}
LOCAL_IMAGE = re.compile(r"/task-images/([a-f0-9]{32}\.(?:png|jpg|gif|webp))")


def image_path(name):
    """Resolve only generated raster names inside the attachment directory."""
    if not re.fullmatch(r"[a-f0-9]{32}\.(?:png|jpg|gif|webp)", name):
        return None
    path = Path(settings.DATA_DIR) / "task-images" / name
    return path if path.is_file() else None


def store_image(upload):
    """Accept bounded raster files with matching signatures under generated names."""
    if upload.content_type not in IMAGE_TYPES or upload.size > 15 * 1024 * 1024:
        raise ValidationError("Seleciona uma imagem PNG, JPEG, GIF ou WebP até 15 MB.")
    header = upload.read(16)
    valid = {"image/png": header.startswith(b"\x89PNG\r\n\x1a\n"),
             "image/jpeg": header.startswith(b"\xff\xd8\xff"),
             "image/gif": header.startswith((b"GIF87a", b"GIF89a")),
             "image/webp": header.startswith(b"RIFF") and header[8:12] == b"WEBP"}
    if not valid[upload.content_type]:
        raise ValidationError("O ficheiro não corresponde ao formato de imagem indicado.")
    name = uuid.uuid4().hex + IMAGE_TYPES[upload.content_type]
    folder = Path(settings.DATA_DIR) / "task-images"
    folder.mkdir(parents=True, exist_ok=True)
    upload.seek(0)
    with (folder / name).open("xb") as output:
        for chunk in upload.chunks():
            output.write(chunk)
    return f"![Imagem](/task-images/{name})"


def publish_description_images(text, client, project_id):
    """Upload local images on explicit save/publish, retaining confirmed or uncertain receipts."""
    from . import gitlab
    for match in list(LOCAL_IMAGE.finditer(text)):
        source, name = match.group(0), match[1]
        origin = hashlib.sha256(client.connection.base_url.rstrip("/").encode()).hexdigest()[:16]
        key = f"task_image_upload_{origin}_{project_id}_{name}"
        receipt = AppSetting.objects.filter(key=key).first()
        if receipt and receipt.value.get("url"):
            text = text.replace(source, receipt.value["url"])
            continue
        if receipt:
            raise ValidationError("Um upload anterior ficou sem confirmação. Verifica a imagem no GitLab antes de voltar a anexá-la.")
        path = image_path(name)
        if path is None:
            raise ValidationError("Uma imagem da descrição já não está disponível.")
        receipt = AppSetting.objects.create(key=key, value={"state": "sending"})
        try:
            with path.open("rb") as stream:
                result = client.upload_file(SimpleNamespace(project_id=project_id), File(stream, name=name))
            destination = re.search(r"\]\((/uploads/[^\s)]+)\)", result["markdown"])
            if not destination:
                raise gitlab.GitLabUploadUncertain("O GitLab não confirmou o endereço da imagem.")
        except gitlab.GitLabUploadUncertain:
            receipt.value = {"state": "uncertain"}
            receipt.save(update_fields=["value"])
            raise
        except gitlab.GitLabError:
            receipt.delete()
            raise
        receipt.value = {"url": destination[1]}
        receipt.save(update_fields=["value"])
        text = text.replace(source, destination[1])
    return text
