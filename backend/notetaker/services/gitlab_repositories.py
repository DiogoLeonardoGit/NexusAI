"""Repository identities and shared visibility without changing existing issue links."""

from django.db.models import Q
from rest_framework.exceptions import ValidationError

from notetaker.models import AppSetting, GitLabConnection

SELECTION_KEY = "gitlab_visible_repositories"
DETACHED_KEY = "gitlab_detached_repositories"
_SAVED_SELECTION = object()


def detached_ids():
    """Keep disconnected identities for history and duplicate-free reconnection."""
    value = AppSetting.objects.filter(key=DETACHED_KEY).values_list("value", flat=True).first()
    return value if isinstance(value, list) else []


def is_detached(config):
    """Distinguish unlinking a repository from pausing the whole integration."""
    return config.pk in detached_ids()


def detach(config):
    """Stop repository access without deleting tasks, labels, pending edits or time."""
    identifiers = detached_ids()
    if config.pk not in identifiers:
        identifiers.append(config.pk)
    AppSetting.objects.update_or_create(key=DETACHED_KEY, defaults={"value": identifiers})
    selected = selection()
    if selected is not None:
        save_selection([identifier for identifier in selected if identifier != config.pk])


def repositories():
    """Keep credentials bound to the original instance while reusing existing connection rows."""
    primary = GitLabConnection.objects.filter(pk=1).first()
    if not primary or not primary.base_url:
        return GitLabConnection.objects.none()
    return GitLabConnection.objects.filter(base_url=primary.base_url).exclude(project_path="").exclude(pk__in=detached_ids()).order_by("pk")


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
            config = connection()
            if is_detached(config):
                raise ValidationError("Este repositório foi desvinculado.")
            return config
        config = repositories().filter(pk=identifier).first()
        if config is None:
            raise ValidationError({"repository_id": "Escolhe um repositório configurado."})
        return config
    if required:
        choices = list(repositories()[:2])
        if len(choices) > 1:
            raise ValidationError({"repository_id": "Escolhe o repositório de destino."})
        if not choices:
            raise ValidationError({"repository_id": "Liga primeiro um repositório GitLab."})
        return choices[0]
    from .gitlab_sync import connection
    return connection()


def selection():
    """None means all origins; 'local' explicitly selects tasks without a linked destination."""
    value = AppSetting.objects.filter(key=SELECTION_KEY).values_list("value", flat=True).first()
    return value if isinstance(value, list) else None


def save_selection(identifiers):
    if identifiers is not None:
        if (not isinstance(identifiers, list) or len(identifiers) > 101
                or any(item != "local" and (type(item) is not int or item < 1) for item in identifiers)):
            raise ValidationError("Seleciona repositórios válidos.")
        identifiers = list(dict.fromkeys(identifiers))
        if set(identifiers) - {"local"} - set(repositories().values_list("pk", flat=True)):
            raise ValidationError("Seleciona apenas repositórios configurados.")
    AppSetting.objects.update_or_create(key=SELECTION_KEY, defaults={"value": identifiers if identifiers is not None else {"all": True}})


def metadata(config):
    """Publish safe per-repository rules and catalogues, never credentials."""
    from .gitlab import workflow, writes_enabled
    return {"id": config.pk, "project_id": config.project_id, "name": config.project_path,
            "base_url": config.base_url, "enabled": config.enabled, "read_only": not writes_enabled(config), "error": config.error,
            "last_sync_at": config.last_sync_at, **workflow(config),
            "available_tag_ids": list(config.gitlablabel_set.filter(project_id=config.project_id, available=True).values_list("tag_id", flat=True))}


def visible_tasks(queryset, identifiers=_SAVED_SELECTION):
    """Apply saved visibility by default, or an explicit read-only presentation scope."""
    if identifiers is _SAVED_SELECTION:
        identifiers = selection()
    if identifiers is None:
        return queryset
    if not identifiers:
        return queryset.none()
    selected = [identifier for identifier in identifiers if type(identifier) is int]
    linked = set(repositories().values_list("pk", flat=True))
    planned, chosen = [], []
    for key, destination in AppSetting.objects.filter(key__startswith="task_gitlab_repository_").values_list("key", "value"):
        task_id = key.removeprefix("task_gitlab_repository_")
        if type(destination) is int and destination in linked and task_id.isdecimal():
            planned.append(int(task_id))
            if destination in selected:
                chosen.append(int(task_id))
    scope = Q(gitlab__connection_id__in=selected) | Q(gitlab__isnull=True, pk__in=chosen)
    if "local" in identifiers:
        scope |= (Q(gitlab__isnull=True) & ~Q(pk__in=planned)) | Q(gitlab__connection_id__in=detached_ids())
    return queryset.filter(scope)


def available_tasks(queryset):
    """Detached tasks stay local and visible even after losing remote assignment."""
    return queryset.exclude(gitlab__hidden=True).filter(Q(gitlab__isnull=True) | Q(gitlab__active=True) | Q(gitlab__connection_id__in=detached_ids()))


def workflow_key(config=None):
    return "gitlab_workflow" if config is None or config.pk in (None, 1) else f"gitlab_workflow_{config.pk}"


def destination(task=None, identifier=None):
    """Reuse a saved local destination and reject changing the origin of an imported issue."""
    if task is not None and hasattr(task, "gitlab"):
        config = task.gitlab.connection
        if is_detached(config):
            raise ValidationError("Este repositório foi desvinculado. Volta a ligá-lo para usar o GitLab.")
        if identifier not in (None, "") and str(identifier) != str(config.pk):
            raise ValidationError("Não podes alterar o repositório de um issue importado.")
        return config
    if identifier in (None, "") and task is not None:
        identifier = AppSetting.objects.filter(key=f"task_gitlab_repository_{task.pk}").values_list("value", flat=True).first()
    return repository(identifier, required=True)


def destination_id(task):
    if hasattr(task, "gitlab"):
        return None if is_detached(task.gitlab.connection) else task.gitlab.connection_id
    identifier = AppSetting.objects.filter(key=f"task_gitlab_repository_{task.pk}").values_list("value", flat=True).first()
    return identifier if repositories().filter(pk=identifier).exists() else None
