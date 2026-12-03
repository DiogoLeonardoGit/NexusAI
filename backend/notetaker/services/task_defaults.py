"""Validate task view preferences and apply additive creation defaults."""
from rest_framework.exceptions import ValidationError
from notetaker.models import AppSetting, Tag


def preferences_key(repository_id=None):
    """Keep repository preferences independent while preserving local task defaults."""
    return f"task_preferences_{repository_id}" if repository_id is not None else "task_preferences_local"


def preferences(repository_id=None):
    """Fall back to the existing settings until this repository is configured."""
    config = AppSetting.objects.filter(key=preferences_key(repository_id)).values_list("value", flat=True).first()
    if not isinstance(config, dict):
        config = AppSetting.objects.filter(key="task_preferences").values_list("value", flat=True).first()
    return config if isinstance(config, dict) else {}


def validate_preference_setting(key, value):
    """Validate scoped settings on every API write and reject disconnected destinations."""
    if key in ("task_preferences", "task_preferences_local"):
        return validate_preferences(value)
    if key == "task_group_by_label":
        if type(value) is not bool:
            raise ValidationError("Indica true ou false para agrupar por etiqueta.")
        return value
    if key.startswith("task_preferences_"):
        from .gitlab_repositories import repository
        identifier = key.removeprefix("task_preferences_")
        config = repository(identifier, required=True)
        if key != preferences_key(config.pk):
            raise ValidationError("Repositório inválido para as configurações de tarefas.")
        return validate_preferences(value)


def validate_preferences(value):
    """Reject malformed criteria before saving user-configurable task views."""
    # Accept the legacy defaultView key for compatibility, without applying its old rule.
    if not isinstance(value, dict) or set(value) - {"views", "filters", "defaultView", "defaultTags", "excludedTags"}:
        raise ValidationError("Configuração de vistas inválida.")
    for key in ("views", "filters"):
        items = value.get(key, [])
        if not isinstance(items, list) or len(items) > 100:
            raise ValidationError("Define até 100 vistas ou filtros.")
        seen = set()
        for item in items:
            if not isinstance(item, dict) or set(item) - {"id", "name", "kind", "tag", "status", "owner", "include", "exclude", "collapsed", "width", "created_at"}:
                raise ValidationError("Critérios de vista inválidos.")
            identifier = item.get("id")
            if type(identifier) not in (str, int) or not str(identifier) or len(str(identifier)) > 100 or str(identifier) in seen:
                raise ValidationError("Identificador de vista inválido ou repetido.")
            seen.add(str(identifier))
            if not isinstance(item.get("name"), str) or not item["name"].strip() or len(item["name"]) > 120:
                raise ValidationError("Indica um nome de vista até 120 caracteres.")
            if item.get("status", "all") not in ("open", "done", "all") or item.get("owner", "all") not in ("all", "self", "other", "unknown"):
                raise ValidationError("Estado ou responsável inválido.")
            if item.get("kind", "status") not in ("label", "status", "unassigned"):
                raise ValidationError("Tipo de vista inválido.")
            if item.get("kind") == "label" and (type(item.get("tag")) is not int or not Tag.objects.filter(pk=item["tag"]).exists()):
                raise ValidationError("Seleciona uma etiqueta existente para a vista.")
            if "width" in item and (type(item["width"]) is not int or not 240 <= item["width"] <= 900):
                raise ValidationError("Largura de coluna inválida.")
            for field in ("include", "exclude"):
                _validate_tags(item.get(field, []))
            if set(item.get("include", [])) & set(item.get("exclude", [])):
                raise ValidationError("Uma etiqueta não pode ser incluída e excluída na mesma vista.")
    _validate_tags(value.get("excludedTags", []))
    _validate_tags(value.get("defaultTags", []))
    return value


def _validate_tags(identifiers):
    """Bound positive tag identifiers; deleted tag references remain harmless."""
    if not isinstance(identifiers, list) or len(identifiers) > 100 or any(type(item) is not int or item <= 0 for item in identifiers):
        raise ValidationError("Indica uma lista de etiquetas válidas.")


def apply_task_defaults(task):
    """Add explicit default labels while preserving selected and imported memberships."""
    if task.creation_source == task.CreationSource.GITLAB:
        return
    from .gitlab_repositories import destination_id
    config = preferences(destination_id(task))
    identifiers = set(config.get("defaultTags", []))
    if identifiers:
        task.tags.add(*Tag.objects.filter(pk__in=identifiers))
