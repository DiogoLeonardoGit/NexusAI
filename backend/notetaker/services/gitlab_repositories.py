"""Repository identities and shared visibility without changing existing issue links."""

from django.db.models import Q
from rest_framework.exceptions import ValidationError

from notetaker.models import AppSetting, GitLabConnection

SELECTION_KEY = "gitlab_visible_repositories"


def repositories():
    """Keep credentials bound to the original instance while reusing existing connection rows."""
    primary = GitLabConnection.objects.filter(pk=1).first()
    if not primary or not primary.base_url:
        return GitLabConnection.objects.none()
    return GitLabConnection.objects.filter(base_url=primary.base_url).exclude(project_path="").order_by("pk")


def repository(identifier=None, *, required=False):
    """Resolve an explicit destination; never choose arbitrarily among multiple repositories."""
    if identifier not in (None, ""):
        try:
            if isinstance(identifier, bool):
                raise ValueError()
            identifier = int(identifier)
        except (ValueError, TypeError):
            raise ValidationError({"repository_id": "Repositório inválido."})
        if identifier == 1:
            from .gitlab_sync import connection
            return connection()
        config = repositories().filter(pk=identifier).first()
        if config is None:
            raise ValidationError({"repository_id": "Escolhe um repositório configurado."})
        return config
    if required and repositories().count() > 1:
        raise ValidationError({"repository_id": "Escolhe o repositório de destino."})
    from .gitlab_sync import connection
    return connection()


def selection():
    """None means all configured repositories; an empty list means no GitLab tasks."""
    value = AppSetting.objects.filter(key=SELECTION_KEY).values_list("value", flat=True).first()
    return value if isinstance(value, list) else None


def save_selection(identifiers):
    if identifiers is not None:
        if (not isinstance(identifiers, list) or len(identifiers) > 100
                or any(type(item) is not int or item < 1 for item in identifiers)):
            raise ValidationError("Seleciona repositórios válidos.")
        identifiers = list(dict.fromkeys(identifiers))
        if set(identifiers) - set(repositories().values_list("pk", flat=True)):
            raise ValidationError("Seleciona apenas repositórios configurados.")
    AppSetting.objects.update_or_create(key=SELECTION_KEY, defaults={"value": identifiers if identifiers is not None else {"all": True}})


def metadata(config):
    """Publish safe per-repository rules and catalogues, never credentials."""
    from .gitlab import workflow
    return {"id": config.pk, "project_id": config.project_id, "name": config.project_path,
            "base_url": config.base_url, "enabled": config.enabled, "error": config.error,
            "last_sync_at": config.last_sync_at, **workflow(config),
            "available_tag_ids": list(config.gitlablabel_set.filter(project_id=config.project_id, available=True).values_list("tag_id", flat=True))}


def visible_tasks(queryset):
    """Apply one selection to task lists, searches and AI context; local tasks remain visible."""
    identifiers = selection()
    if identifiers is None:
        return queryset
    return queryset.filter(Q(gitlab__isnull=True) | Q(gitlab__connection_id__in=identifiers))


def workflow_key(config=None):
    return "gitlab_workflow" if config is None or config.pk in (None, 1) else f"gitlab_workflow_{config.pk}"


def destination(task=None, identifier=None):
    """Reuse a saved local destination and reject changing the origin of an imported issue."""
    if task is not None and hasattr(task, "gitlab"):
        config = task.gitlab.connection
        if identifier not in (None, "") and str(identifier) != str(config.pk):
            raise ValidationError("Não podes alterar o repositório de um issue importado.")
        return config
    if identifier in (None, "") and task is not None:
        identifier = AppSetting.objects.filter(key=f"task_gitlab_repository_{task.pk}").values_list("value", flat=True).first()
    return repository(identifier, required=True)


def destination_id(task):
    if hasattr(task, "gitlab"):
        return task.gitlab.connection_id
    return AppSetting.objects.filter(key=f"task_gitlab_repository_{task.pk}").values_list("value", flat=True).first()
