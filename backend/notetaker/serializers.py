from datetime import timedelta
from pathlib import Path

from django.db import transaction
from django.db.models import Prefetch, Q
from django.utils import timezone
from rest_framework import serializers

from .models import (
    ActiveListeningLog,
    AppSetting,
    AudioChunk,
    CaptureSession,
    Note,
    OutlookEvent,
    OutlookSeries,
    Project,
    Tag,
    GitLabTask,
    GitLabLabel,
    ProcessingJob,
    Reminder,
    Speaker,
    Summary,
    Task,
    TaskSection,
    TaskTimeEntry,
    TranscriptSegment,
    transcript_segment_sort_key,
)
from .services.outlook_sync import event_details, event_series, meeting_series, notification_offsets, series_meetings


class TranscriptSegmentSerializer(serializers.ModelSerializer):
    speaker_label = serializers.CharField(source="speaker.label", read_only=True)

    class Meta:
        model = TranscriptSegment
        fields = "__all__"


class TimelineTranscriptSegmentSerializer(TranscriptSegmentSerializer):
    timeline_start_ms = serializers.IntegerField(read_only=True)
    timeline_end_ms = serializers.IntegerField(read_only=True)

    class Meta(TranscriptSegmentSerializer.Meta):
        fields = "__all__"


class SummarySerializer(serializers.ModelSerializer):
    pending_actions = serializers.SerializerMethodField()

    def get_pending_actions(self, instance):
        """Expose live meeting actions without storing a duplicate task list in summaries."""
        if instance.kind != Summary.Kind.MEETING or not instance.session_id:
            return []
        tasks = instance.session.tasks.exclude(
            status__in=[Task.Status.DONE, Task.Status.CANCELLED],
        ).order_by("created_at", "pk")
        return [{
            "id": task.pk,
            "title": task.title,
            "owner_label": task.owner_name or (
                "Eu" if task.owner == Task.Owner.SELF else "Responsável por definir"
            ),
            "due_at": serializers.DateTimeField().to_representation(task.due_at) if task.due_at else None,
            "date_phrase": task.date_phrase,
            "due_is_ambiguous": task.due_is_ambiguous,
        } for task in tasks]

    class Meta:
        model = Summary
        fields = "__all__"


class SpeakerSerializer(serializers.ModelSerializer):
    def validate_label(self, value):
        value = value.strip()
        if not value:
            raise serializers.ValidationError("Indica o nome do participante.")
        return value

    def validate(self, attrs):
        if self.instance is None and Speaker.objects.filter(session=attrs.get("session"), label=attrs.get("label")).exists():
            raise serializers.ValidationError("Já existe um participante com esse nome nesta reunião.")
        return attrs

    class Meta:
        model = Speaker
        fields = "__all__"
        validators = []


class ProcessingStatusSerializer(serializers.Serializer):
    state = serializers.CharField()
    pending = serializers.IntegerField()
    running = serializers.IntegerField()
    failed = serializers.IntegerField()
    cancelled = serializers.IntegerField()
    completed_chunks = serializers.IntegerField()
    total_chunks = serializers.IntegerField()
    microphone_completed_chunks = serializers.IntegerField()
    microphone_total_chunks = serializers.IntegerField()
    system_completed_chunks = serializers.IntegerField()
    system_total_chunks = serializers.IntegerField()
    processed_audio_ms = serializers.IntegerField()
    total_audio_ms = serializers.IntegerField()
    remaining_audio_ms = serializers.IntegerField()
    retranscription_available = serializers.BooleanField()
    retranscription_missing_chunks = serializers.IntegerField()
    transcription_complete = serializers.BooleanField()
    phase = serializers.CharField()
    message = serializers.CharField()
    retryable = serializers.BooleanField()
    active_kind = serializers.CharField(allow_blank=True)
    attempts = serializers.IntegerField()
    last_updated_at = serializers.DateTimeField(allow_null=True)
    progress_percent = serializers.IntegerField()
    progress_phase = serializers.CharField(allow_blank=True)
    progress_started_at = serializers.DateTimeField(allow_null=True)
    processing_started_at = serializers.DateTimeField(allow_null=True)


class CaptureSessionSerializer(serializers.ModelSerializer):
    processing = serializers.SerializerMethodField()
    outlook = serializers.SerializerMethodField()
    series = serializers.SerializerMethodField()
    series_title = serializers.SerializerMethodField()

    def get_series(self, instance):
        series = meeting_series(instance)
        return series.pk if series else None

    def get_series_title(self, instance):
        series = meeting_series(instance)
        return series.title if series else ""

    def validate_recurring_series(self, value):
        if value is not None:
            from .services.outlook_sync import configuration
            if value.account_id != configuration().get("account_id") or value.unavailable:
                raise serializers.ValidationError("Seleciona uma série disponível da conta Outlook ligada.")
        return value

    def get_outlook(self, instance):
        event = getattr(instance, "outlook_event", None)
        return OutlookEventSerializer(event).data if event else None

    @transaction.atomic
    def update(self, instance, validated_data):
        """Share local project/labels across existing and future occurrences of a series."""
        organization_changed = bool({"project", "tags"} & validated_data.keys())
        association_changed = "recurring_series" in validated_data
        if organization_changed or association_changed:
            AppSetting.objects.filter(key="outlook_connection").update(updated_at=timezone.now())
        previous_event = getattr(instance, "outlook_event", None) if association_changed else None
        previous_offsets = notification_offsets(previous_event) if previous_event else None
        instance = super().update(instance, validated_data)
        if previous_event:
            previous_event.session = instance
            if previous_offsets != notification_offsets(previous_event):
                previous_event.before_notified_at = previous_event.start_notified_at = None
                previous_event.save(update_fields=["before_notified_at", "start_notified_at"])
        series = meeting_series(instance)
        if association_changed and series and series.organization_configured and not organization_changed:
            instance.project_id = series.project_id
            instance.save(update_fields=["project"])
            instance.tags.set(series.tags.all())
        if organization_changed and series:
            series = OutlookSeries.objects.select_for_update().get(pk=series.pk)
            series.project_id = instance.project_id
            series.organization_configured = True
            series.save(update_fields=["project", "organization_configured"])
            tag_ids = list(instance.tags.values_list("pk", flat=True))
            series.tags.set(tag_ids)
            meetings = series_meetings(series)
            meetings.update(project_id=series.project_id)
            for meeting in meetings:
                meeting.tags.set(tag_ids)
        return instance

    def create(self, validated_data):
        """Lock new meetings to the user's preferred language, defaulting to Portuguese."""
        if not validated_data.get("language"):
            preferred = AppSetting.objects.filter(key="default_language").values_list("value", flat=True).first()
            validated_data["language"] = preferred if preferred in CaptureSession.Language.values else CaptureSession.Language.PORTUGUESE
        return super().create(validated_data)

    def get_processing(self, instance):
        # Reuse the same rows for all counters; read views prefetch them for the whole page.
        jobs = list(instance.processingjob_set.all())
        chunks = list(instance.audio_chunks.all())
        post_jobs = []
        for kind in (ProcessingJob.Kind.DIARIZE, ProcessingJob.Kind.SUMMARIZE, ProcessingJob.Kind.EXTRACT):
            latest = max((job for job in jobs if job.kind == kind), key=lambda job: job.created_at, default=None)
            if latest:
                post_jobs.append(latest)
        stale_before = timezone.now() - timedelta(minutes=15)
        running = sum(job.status == ProcessingJob.Status.RUNNING and job.updated_at >= stale_before for job in post_jobs)
        stalled = sum(job.status == ProcessingJob.Status.RUNNING and job.updated_at < stale_before for job in post_jobs)
        pending = sum(job.status == ProcessingJob.Status.PENDING for job in post_jobs)
        failed = sum(job.status == ProcessingJob.Status.FAILED for job in post_jobs) + stalled
        cancelled = sum(job.status == ProcessingJob.Status.CANCELLED for job in post_jobs)
        total_chunks = len(chunks)
        completed_chunks = sum(chunk.status == AudioChunk.Status.COMPLETE for chunk in chunks)
        microphone_chunks = [chunk for chunk in chunks if chunk.source == AudioChunk.Source.MICROPHONE]
        system_chunks = [chunk for chunk in chunks if chunk.source == AudioChunk.Source.SYSTEM]
        total_audio_ms = sum(chunk.duration_ms for chunk in chunks)
        processed_audio_ms = sum(chunk.duration_ms for chunk in chunks if chunk.status == AudioChunk.Status.COMPLETE)
        available_chunks = sum(bool(
            chunk.file_path and Path(chunk.file_path).is_file()
        ) for chunk in chunks)
        retranscription_available = available_chunks > 0
        active_chunks = sum(chunk.status in (AudioChunk.Status.PENDING, AudioChunk.Status.PROCESSING) for chunk in chunks)
        transcription_job = min((job for job in jobs if job.kind == ProcessingJob.Kind.TRANSCRIBE and job.status in (ProcessingJob.Status.PENDING, ProcessingJob.Status.RUNNING)), key=lambda job: job.created_at, default=None)
        failed_chunks = sum(chunk.status == AudioChunk.Status.FAILED for chunk in chunks)
        cancelled_chunks = sum(chunk.status == AudioChunk.Status.CANCELLED for chunk in chunks)
        chunks_finished = bool(total_chunks) and completed_chunks == total_chunks
        active_job = next(
            (
                job
                for job in post_jobs
                if job.status == ProcessingJob.Status.RUNNING and job.updated_at >= stale_before
            ),
            None,
        )
        queued_job = next(
            (job for job in post_jobs if job.status == ProcessingJob.Status.PENDING),
            None,
        )
        summary_job = next(
            (job for job in post_jobs if job.kind == ProcessingJob.Kind.SUMMARIZE),
            None,
        )
        summary_exists = any(item.kind == Summary.Kind.MEETING for item in instance.summaries.all())
        summary_complete = (
            summary_job is not None
            and summary_job.status == ProcessingJob.Status.COMPLETE
            and summary_exists
        )
        summary_missing = (
            instance.status == CaptureSession.Status.COMPLETE
            and chunks_finished
            and summary_job is not None
            and summary_job.status == ProcessingJob.Status.COMPLETE
            and not summary_exists
        )
        blocking_failed = failed
        if summary_complete:
            blocking_failed = sum(
                (
                    job.status == ProcessingJob.Status.FAILED
                    or (
                        job.status == ProcessingJob.Status.RUNNING
                        and job.updated_at < stale_before
                    )
                )
                and job.updated_at > summary_job.updated_at
                for job in post_jobs
            )
        current_job = transcription_job if active_chunks and transcription_job else active_job or queued_job
        job_messages = {
            ProcessingJob.Kind.SUMMARIZE: "A analisar reunião",
            ProcessingJob.Kind.EXTRACT: "A criar tarefas",
            ProcessingJob.Kind.DIARIZE: "A identificar participantes",
        }
        if active_chunks:
            state = "processing"
            phase = "transcription"
            message = "A transcrever áudio"
        elif running or pending:
            state = "pending"
            phase = current_job.kind
            message = job_messages[current_job.kind]
        elif blocking_failed or failed_chunks or summary_missing:
            state = "failed"
            phase = "post_processing"
            message = "O resumo não foi criado" if summary_missing else "O processamento falhou"
        elif summary_complete:
            state = "complete"
            phase = "complete"
            message = "Processamento concluído"
        elif cancelled or cancelled_chunks:
            state = "cancelled"
            phase = "cancelled"
            message = "Processamento cancelado"
        elif chunks_finished:
            state = "complete"
            phase = "complete"
            message = "Processamento concluído"
        else:
            state = "idle"
            phase = "idle"
            message = "Sem processamento pendente"
        return ProcessingStatusSerializer(
            {
                "state": state,
                "pending": pending,
                "running": running,
                "failed": failed,
                "cancelled": cancelled,
                "completed_chunks": completed_chunks,
                "total_chunks": total_chunks,
                "microphone_completed_chunks": sum(chunk.status == AudioChunk.Status.COMPLETE for chunk in microphone_chunks),
                "microphone_total_chunks": len(microphone_chunks),
                "system_completed_chunks": sum(chunk.status == AudioChunk.Status.COMPLETE for chunk in system_chunks),
                "system_total_chunks": len(system_chunks),
                "processed_audio_ms": processed_audio_ms,
                "total_audio_ms": total_audio_ms,
                "remaining_audio_ms": max(0, total_audio_ms - processed_audio_ms),
                "retranscription_available": retranscription_available,
                "retranscription_missing_chunks": total_chunks - available_chunks,
                "transcription_complete": chunks_finished,
                "phase": phase,
                "message": message,
                "retryable": state == "failed",
                "active_kind": current_job.kind if current_job else "",
                "attempts": current_job.attempts if current_job else 0,
                "last_updated_at": current_job.updated_at if current_job else None,
                "progress_percent": current_job.progress_percent if current_job else 0,
                "progress_phase": current_job.progress_phase if current_job else "",
                "progress_started_at": current_job.progress_started_at if current_job else None,
                "processing_started_at": current_job.progress_started_at if current_job else None,
            }
        ).data

    class Meta:
        model = CaptureSession
        fields = "__all__"


class CaptureSessionDetailSerializer(CaptureSessionSerializer):
    segments = serializers.SerializerMethodField()
    summaries = SummarySerializer(many=True, read_only=True)
    speakers = serializers.SerializerMethodField()
    notes = serializers.SerializerMethodField()
    series_notes = serializers.SerializerMethodField()
    series_session_ids = serializers.SerializerMethodField()
    related_tasks = serializers.SerializerMethodField()

    def get_related_tasks(self, instance):
        """Meeting context is independent of the global repository presentation filter."""
        from .services.gitlab_repositories import available_tasks
        meeting_ids = self.get_series_session_ids(instance) or [instance.pk]
        series = meeting_series(instance)
        scope = Q(session_id__in=meeting_ids)
        if series:
            scope |= Q(series=series)
        tasks = available_tasks(Task.objects.filter(scope).select_related("session", "series__project", "source_segment", "gitlab__connection").prefetch_related("tags", "time_entries", Prefetch("reminders", queryset=Reminder.objects.exclude(status=Reminder.Status.CANCELLED).order_by("-created_at"), to_attr="display_reminders")))
        return TaskSerializer(tasks, many=True, context=self.context).data

    def get_series_session_ids(self, instance):
        series = meeting_series(instance)
        if not series:
            return []
        return list(series_meetings(series).values_list("pk", flat=True))

    def get_series_notes(self, instance):
        series = meeting_series(instance)
        if not series:
            return []
        notes = Note.objects.filter(Q(series=series) | Q(session__in=series_meetings(series))).distinct()
        return NoteSerializer(notes.select_related("session", "series").prefetch_related("tags"), many=True, context=self.context).data

    def get_notes(self, instance):
        return NoteSerializer(instance.notes.select_related("session", "series").prefetch_related("tags"), many=True, context=self.context).data

    def get_segments(self, instance):
        segments = list(instance.segments.select_related("speaker", "chunk", "session"))
        segments.sort(key=transcript_segment_sort_key)
        return TimelineTranscriptSegmentSerializer(segments, many=True).data

    def get_speakers(self, instance):
        speakers = instance.speakers.all()
        return SpeakerSerializer(speakers, many=True).data

    class Meta(CaptureSessionSerializer.Meta):
        fields = "__all__"


class OutlookEventSerializer(serializers.ModelSerializer):
    """Expose local event identities without any Microsoft credential."""

    recurring = serializers.SerializerMethodField()
    notification_minutes = serializers.SerializerMethodField()
    available = serializers.SerializerMethodField()
    details = serializers.SerializerMethodField()
    series = serializers.SerializerMethodField()
    source_series = serializers.IntegerField(source="series_id", read_only=True, allow_null=True)
    series_associated = serializers.SerializerMethodField()

    def get_details(self, instance):
        # Normalize cached location text too, so older Webex invitations need no resynchronization.
        return event_details(instance.details)

    def get_series(self, instance):
        series = event_series(instance)
        return series.pk if series else None

    def get_series_associated(self, instance):
        return bool(instance.session_id and instance.session.recurring_series_id)

    def get_recurring(self, instance):
        return event_series(instance) is not None

    def get_notification_minutes(self, instance):
        from .services.outlook_sync import notification_offsets
        return notification_offsets(instance)

    def get_available(self, instance):
        from .services.outlook_sync import event_available
        return event_available(instance)

    class Meta:
        model = OutlookEvent
        fields = ("id", "title", "starts_at", "ends_at", "all_day", "cancelled", "session", "series", "source_series", "series_associated", "recurring", "details", "available", "notification_minutes", "before_notified_at", "start_notified_at")
        read_only_fields = fields


class NoteSerializer(serializers.ModelSerializer):
    series_title = serializers.CharField(source="series.title", read_only=True, default="")
    source_meeting_id = serializers.SerializerMethodField()

    def get_source_meeting_id(self, instance):
        if instance.session_id:
            return instance.session_id
        if instance.series_id:
            request = self.context.get("request")
            if request is not None and request.method == "GET":
                cache = self.context.setdefault("_note_series_meetings", {})
                if instance.series_id not in cache:
                    cache[instance.series_id] = series_meetings(instance.series).order_by("started_at", "pk").values_list("pk", flat=True).first()
                return cache[instance.series_id]
            return series_meetings(instance.series).order_by("started_at", "pk").values_list("pk", flat=True).first()
        return None

    def validate(self, attrs):
        session = attrs.get("session", getattr(self.instance, "session", None))
        series = attrs.get("series", getattr(self.instance, "series", None))
        if session is not None and series is not None:
            raise serializers.ValidationError("Uma nota pertence a uma ocorrência ou à série, não às duas.")
        return attrs

    class Meta:
        model = Note
        fields = "__all__"


class TaskSectionSerializer(serializers.ModelSerializer):
    """Create a label-backed view; reuse the existing label catalogue."""

    tag = serializers.PrimaryKeyRelatedField(queryset=Tag.objects.all(), required=False)
    name = serializers.CharField(max_length=120, required=False)

    class Meta:
        model = TaskSection
        fields = ("id", "name", "tag", "collapsed", "created_at")
        read_only_fields = ("created_at",)

    def validate(self, attrs):
        if self.instance and ("name" in attrs or "tag" in attrs):
            raise serializers.ValidationError("Edita o nome através da etiqueta; esta vista só permite recolher/expandir.")
        if not self.instance and not attrs.get("tag") and not attrs.get("name", "").strip():
            raise serializers.ValidationError("Escolhe uma etiqueta ou indica um nome.")
        if attrs.get("tag") and TaskSection.objects.filter(tag=attrs["tag"]).exists():
            raise serializers.ValidationError("Já existe uma vista para esta etiqueta.")
        return attrs

    def create(self, validated_data):
        with transaction.atomic():
            tag = validated_data.pop("tag", None)
            name = validated_data.pop("name", "").strip()
            if tag is None:
                tag, _ = Tag.objects.get_or_create(name=name)
            if TaskSection.objects.filter(tag=tag).exists():
                raise serializers.ValidationError("Já existe uma vista para esta etiqueta.")
            return TaskSection.objects.create(tag=tag, name=tag.name[:120], **validated_data)

    def to_representation(self, instance):
        result = super().to_representation(instance)
        result["name"] = instance.tag.name
        return result


class TaskTimeEntrySerializer(serializers.ModelSerializer):
    """Accept only positive, whole-minute manual entries; delivery metadata is read-only."""
    duration_seconds = serializers.IntegerField(min_value=60, max_value=2147483647)

    class Meta:
        model = TaskTimeEntry
        fields = ("id", "duration_seconds", "sync_state", "error", "created_at", "synced_at")
        read_only_fields = ("id", "sync_state", "error", "created_at", "synced_at")

    def validate_duration_seconds(self, value):
        if value % 60:
            raise serializers.ValidationError("Regista o tempo em minutos inteiros.")
        return value


class TaskSerializer(serializers.ModelSerializer):
    def create(self, validated_data):
        """Create the task, local milestone plan, destination labels and reminder atomically."""
        from .services.task_defaults import apply_task_defaults
        with transaction.atomic():
            repository_id = validated_data.pop("_repository_id", None)
            reminder_offset = validated_data.pop("reminder_offset_minutes", None)
            reminder_repeat = validated_data.pop("reminder_repeat_minutes", 0)
            planning = validated_data.pop("_local_milestone", None)
            validated_data.pop("milestone_id", None)
            task = super().create(validated_data)
            if repository_id is not None:
                AppSetting.objects.create(key=f"task_gitlab_repository_{task.pk}", value=repository_id)
            apply_task_defaults(task)
            if planning:
                AppSetting.objects.create(key=f"task_milestone_{task.pk}", value=planning)
            if task.due_at and not task.due_is_ambiguous and task.status not in (Task.Status.DONE, Task.Status.CANCELLED):
                Reminder.schedule_for(task, minutes_before=reminder_offset if reminder_offset is not None else 15, repeat_minutes=reminder_repeat)
            return task

    gitlab_assignee_id = serializers.IntegerField(min_value=1, allow_null=True, required=False)
    repository_id = serializers.IntegerField(min_value=1, allow_null=True, required=False, write_only=True)
    gitlab_repository_id = serializers.SerializerMethodField()
    milestone_id = serializers.IntegerField(min_value=1, allow_null=True, required=False, write_only=True)
    milestone = serializers.SerializerMethodField()
    # Global tasks inherit the series project; occurrence tasks retain their meeting's project.
    project = serializers.SerializerMethodField()
    series_title = serializers.CharField(source="series.title", read_only=True, default="")
    series_meeting_id = serializers.SerializerMethodField()
    gitlab = serializers.SerializerMethodField()
    gitlab_export = serializers.SerializerMethodField()
    time_tracking = serializers.SerializerMethodField()
    estimate_seconds = serializers.IntegerField(min_value=60, max_value=2147483647, required=False)
    reminder_offset_minutes = serializers.IntegerField(min_value=0, max_value=365 * 24 * 60, required=False, write_only=True)
    reminder_repeat_minutes = serializers.IntegerField(min_value=0, max_value=10080, required=False, write_only=True)
    time_entry = TaskTimeEntrySerializer(required=False, write_only=True)
    source_meeting_id = serializers.IntegerField(source="source_segment.session_id", read_only=True)
    source_start_ms = serializers.IntegerField(source="source_segment.timeline_start_ms", read_only=True)
    meeting_title = serializers.CharField(source="session.title", read_only=True)

    reminder_at = serializers.SerializerMethodField()
    reminder_status = serializers.SerializerMethodField()
    reminder_notified_at = serializers.SerializerMethodField()
    reminder_minutes_before = serializers.SerializerMethodField()
    reminder_id = serializers.SerializerMethodField()
    reminder_repeat_interval_minutes = serializers.SerializerMethodField()
    reminder_silenced_at = serializers.SerializerMethodField()
    reminder_next_at = serializers.SerializerMethodField()

    def _read_metadata(self):
        """Share local lookup rows within one GET response; never cache write validation/policies."""
        request = self.context.get("request")
        if request is None or request.method != "GET":
            return None
        if "_task_read_metadata" not in self.context:
            from .services import gitlab
            from .services.gitlab_repositories import DETACHED_KEY, repositories
            settings = dict(AppSetting.objects.filter(
                Q(key__startswith="task_gitlab_repository_") | Q(key__startswith="task_milestone_") |
                Q(key__startswith="gitlab_publish_task_") | Q(key__startswith=gitlab.WRITE_SETTING) | Q(key=DETACHED_KEY)
            ).values_list("key", "value"))
            detached = settings.get(DETACHED_KEY)
            self.context["_task_read_metadata"] = {"settings": settings, "detached": detached if isinstance(detached, list) else [], "repositories": set(repositories().values_list("pk", flat=True)), "labels": {}, "series_meetings": {}}
        return self.context["_task_read_metadata"]

    def get_project(self, instance):
        if instance.series_id:
            return instance.series.project_id
        return instance.session.project_id if instance.session_id else None

    def get_series_meeting_id(self, instance):
        """Provide a local meeting anchor without assigning a global task to one occurrence."""
        if instance.series_id:
            metadata = self._read_metadata()
            if metadata is not None:
                if instance.series_id not in metadata["series_meetings"]:
                    metadata["series_meetings"][instance.series_id] = series_meetings(instance.series).order_by("started_at", "pk").values_list("pk", flat=True).first()
                return metadata["series_meetings"][instance.series_id]
            return series_meetings(instance.series).order_by("started_at", "pk").values_list("pk", flat=True).first()
        return None

    def validate_series(self, value):
        """Allow global tasks only in an available series belonging to the linked account."""
        if value is not None:
            from .services.outlook_sync import configuration
            if value.account_id != configuration().get("account_id") or value.unavailable:
                raise serializers.ValidationError("Seleciona uma série disponível da conta Outlook ligada.")
        return value

    def validate_estimate_seconds(self, value):
        """Estimates use the same whole-minute precision as manual time records."""
        if value % 60:
            raise serializers.ValidationError("Define a estimativa em minutos inteiros.")
        return value

    def get_gitlab_repository_id(self, instance):
        metadata = self._read_metadata()
        if metadata is not None:
            if hasattr(instance, "gitlab"):
                return None if instance.gitlab.connection_id in metadata["detached"] else instance.gitlab.connection_id
            identifier = metadata["settings"].get(f"task_gitlab_repository_{instance.pk}")
            return identifier if identifier in metadata["repositories"] else None
        from .services.gitlab_repositories import destination_id
        return destination_id(instance)

    def get_time_tracking(self, instance):
        """Combine confirmed remote totals with pending increments without double counting.

        Uncertain entries are displayed separately because the remote total may
        already include them; an imported total must never be sent back as an increment.
        """
        entries = list(instance.time_entries.all())
        pending = sum(entry.duration_seconds for entry in entries if entry.sync_state == TaskTimeEntry.SyncState.PENDING)
        uncertain = sum(entry.duration_seconds for entry in entries if entry.sync_state in (TaskTimeEntry.SyncState.SENDING, TaskTimeEntry.SyncState.UNCERTAIN))
        remote = instance.gitlab.snapshot.get("total_time_spent", 0) if hasattr(instance, "gitlab") else 0
        total = remote + pending if hasattr(instance, "gitlab") else sum(entry.duration_seconds for entry in entries)
        return {"total_seconds": total, "remote_seconds": remote, "pending_seconds": pending,
                "uncertain_seconds": uncertain, "entries_count": len(entries)}

    def get_gitlab_export(self, instance):
        """Expose an uncertain creation state without credentials or remote response bodies."""
        if hasattr(instance, "gitlab"):
            return None
        from .services.gitlab_sync import publish_key
        metadata = self._read_metadata()
        reservation = metadata["settings"].get(publish_key(instance.pk)) if metadata is not None else AppSetting.objects.filter(key=publish_key(instance.pk)).values_list("value", flat=True).first()
        return {"state": reservation.get("state", "uncertain")} if isinstance(reservation, dict) else None

    def get_gitlab(self, instance):
        try:
            link = instance.gitlab
        except GitLabTask.DoesNotExist:
            return None
        from .services.gitlab_repositories import is_detached
        metadata = self._read_metadata()
        detached = link.connection_id in metadata["detached"] if metadata is not None else is_detached(link.connection)
        from .services.gitlab import WRITE_SETTING, write_setting, writes_enabled
        if metadata is not None:
            policy = metadata["settings"].get(write_setting(link.connection))
            write_allowed = (metadata["settings"].get(WRITE_SETTING) if policy is None else policy) is True
            key = (link.connection_id, link.project_id, detached)
            if key not in metadata["labels"]:
                metadata["labels"][key] = list(Tag.objects.values_list("pk", flat=True)) if detached else list(GitLabLabel.objects.filter(connection=link.connection, project_id=link.project_id, available=True).values_list("tag_id", flat=True))
            available_tags = metadata["labels"][key]
        else:
            write_allowed = writes_enabled(link.connection)
            available_tags = list(Tag.objects.values_list("pk", flat=True)) if detached else list(GitLabLabel.objects.filter(connection=link.connection, project_id=link.project_id, available=True).values_list("tag_id", flat=True))
        planning = {**link.snapshot, **link.pending}
        milestone_id = planning.get("milestone_id")
        milestone = link.snapshot.get("milestone")
        if milestone_id and (not milestone or milestone.get("id") != milestone_id):
            milestone = {"id": milestone_id, "title": f"#{milestone_id}"}
        return {"web_url": link.web_url, "issue_iid": link.issue_iid, "project_id": link.project_id,
                "repository_id": link.connection_id, "project_path": link.connection.project_path,
                "assignees": planning.get("assignees", []),
                "start_date": planning.get("start_date"), "milestone": milestone if milestone_id else None,
                "read_only": not write_allowed, "detached": detached, "active": link.active or detached, "hidden": link.hidden, "pending": not detached and (bool(link.pending) or any(
                    entry.sync_state != TaskTimeEntry.SyncState.SENT for entry in instance.time_entries.all())),
                "conflicts": link.conflicts, "error": link.error,
                "available_tag_ids": available_tags}

    def get_milestone(self, instance):
        """Expose local planning and linked milestone selections with one UI contract."""
        if hasattr(instance, "gitlab"):
            values = {**instance.gitlab.snapshot, **instance.gitlab.pending}
            identifier = values.get("milestone_id")
            milestone = values.get("milestone") or {}
            if not identifier:
                return None
            title = milestone.get("title", f"#{identifier}") if milestone.get("id") == identifier else f"#{identifier}"
            return {"id": identifier, "title": title}
        metadata = self._read_metadata()
        planning = metadata["settings"].get(f"task_milestone_{instance.pk}") if metadata is not None else AppSetting.objects.filter(key=f"task_milestone_{instance.pk}").values_list("value", flat=True).first()
        return {"id": planning["id"], "title": planning["title"]} if planning else None

    def validate(self, attrs):
        from .services.gitlab_repositories import destination, is_detached
        session = attrs.get("session", getattr(self.instance, "session", None))
        series = attrs.get("series", getattr(self.instance, "series", None))
        if session is not None and series is not None:
            raise serializers.ValidationError("Uma tarefa pertence a uma reunião ou é global da série, não às duas.")
        if "repository_id" in attrs:
            identifier = attrs.pop("repository_id")
            if identifier is None and self.instance and hasattr(self.instance, "gitlab"):
                raise serializers.ValidationError("Não podes remover o repositório de um issue importado.")
            attrs["_repository_id"] = destination(self.instance, identifier).pk if identifier is not None else None
        if "milestone_id" in attrs:
            local = self.instance is None or not hasattr(self.instance, "gitlab")
            milestone_id = attrs["milestone_id"]
            if local:
                attrs["_local_milestone"] = None
            if milestone_id is not None:
                from .services import gitlab
                from .services.gitlab_sync import connection
                config = destination(self.instance, attrs.get("_repository_id")) if local else self.instance.gitlab.connection
                try:
                    if not config.enabled or not gitlab.has_token():
                        raise gitlab.GitLabError("Ativa a sincronização GitLab para escolher uma milestone.")
                    client = gitlab.GitLabClient(config)
                    project_id = (config.project_id or client.project()["id"]) if local else self.instance.gitlab.project_id
                    available = client.milestones(project_id)
                except gitlab.GitLabError as exc:
                    raise serializers.ValidationError({"milestone_id": str(exc)}) from exc
                selected = next((item for item in available if item["id"] == milestone_id), None)
                if selected is None:
                    raise serializers.ValidationError({"milestone_id": "Escolhe uma milestone disponível neste projeto GitLab."})
                if local:
                    attrs["_local_milestone"] = {"id": milestone_id, "title": selected["title"], "base_url": config.base_url, "project_id": project_id}
        if "project" in self.initial_data:
            raise serializers.ValidationError({"project": "O projeto da tarefa é determinado pela reunião ou série associada."})
        # A single task edit may include planning and an additive time entry.
        if self.instance is None and "time_entry" in attrs:
            raise serializers.ValidationError("Cria a tarefa antes de registar tempo.")
        if self.instance is None and "reminder_offset_minutes" in attrs and not attrs.get("due_at"):
            raise serializers.ValidationError({"due_at": "Define uma data limite para o lembrete."})
        if attrs.get("reminder_repeat_minutes", 0) and not attrs.get("due_at", getattr(self.instance, "due_at", None)):
            raise serializers.ValidationError({"due_at": "Define uma data limite para o lembrete recorrente."})
        if self.instance is None or not hasattr(self.instance, "gitlab"):
            self._validate_local_owner(attrs)
            return attrs
        link = self.instance.gitlab
        if is_detached(link.connection):
            self._validate_local_owner(attrs)
            return attrs
        if not link.active or link.hidden:
            raise serializers.ValidationError("Esta tarefa está indisponível ou oculta.")
        self._validate_gitlab_owner(attrs, link)
        if attrs.get("status", self.instance.status) not in {"todo", "done"}:
            raise serializers.ValidationError("As tarefas GitLab mantêm o estado aberta/concluída.")
        if "tags" in attrs:
            permitted = set(GitLabLabel.objects.filter(connection=link.connection, project_id=link.project_id,
                                                      available=True).values_list("tag_id", flat=True))
            # Existing unavailable labels can be kept or removed, but not newly added.
            permitted.update(self.instance.tags.values_list("id", flat=True))
            if any(tag.pk not in permitted for tag in attrs["tags"]):
                raise serializers.ValidationError({"tags": "Escolhe etiquetas existentes neste projeto GitLab."})
        return attrs

    def _validate_gitlab_owner(self, attrs, link):
        """Queue one validated project member only when ownership actually changes."""
        fields = ("owner", "owner_name", "gitlab_assignee_id")
        if not any(field in attrs and attrs[field] != getattr(self.instance, field) for field in fields):
            return
        from .services import gitlab
        owner = attrs.get("owner", self.instance.owner)
        assignee_id = attrs.get("gitlab_assignee_id", self.instance.gitlab_assignee_id)
        if owner not in (Task.Owner.SELF, Task.Owner.OTHER) or (owner == Task.Owner.OTHER and assignee_id is None):
            raise serializers.ValidationError({"gitlab_assignee_id": "Escolhe Eu ou um utilizador disponível neste projeto GitLab."})
        client = gitlab.GitLabClient(link.connection)
        try:
            user_id = link.connection.user_id or client.get("/user")["id"]
            if owner == Task.Owner.SELF:
                assignee_id = user_id
            person = next((item for item in client.members(link.project_id) if item["id"] == assignee_id), None)
        except gitlab.GitLabError as exc:
            raise serializers.ValidationError({"gitlab_assignee_id": str(exc)}) from exc
        if person is None:
            raise serializers.ValidationError({"gitlab_assignee_id": "Escolhe um utilizador disponível neste projeto GitLab."})
        mine = person["id"] == user_id
        attrs.update(owner=Task.Owner.SELF if mine else Task.Owner.OTHER,
                     owner_name="" if mine else person["name"][:120], gitlab_assignee_id=person["id"])
        attrs["_gitlab_assignees"] = [{key: person.get(key, "") for key in ("id", "name", "username")}]

    def _validate_local_owner(self, attrs):
        """Keep free-text names distinct from validated, stable GitLab identities."""
        if not {"owner", "owner_name", "gitlab_assignee_id"}.intersection(attrs):
            return
        owner = attrs.get("owner", self.instance.owner if self.instance else Task.Owner.UNKNOWN)
        if owner != Task.Owner.OTHER:
            if attrs.get("gitlab_assignee_id") is not None:
                raise serializers.ValidationError({"gitlab_assignee_id": "Escolhe Outro interveniente para indicar um utilizador GitLab."})
            attrs.update(owner_name="", gitlab_assignee_id=None)
            return
        assignee_id = attrs.get("gitlab_assignee_id", self.instance.gitlab_assignee_id if self.instance else None)
        if assignee_id is None:
            name = attrs.get("owner_name", self.instance.owner_name if self.instance else "").strip()
            if not name:
                raise serializers.ValidationError({"owner_name": "Indica um nome ou escolhe um utilizador GitLab."})
            attrs.update(owner_name=name, gitlab_assignee_id=None)
            return
        if self.instance and self.instance.owner == owner and self.instance.gitlab_assignee_id == assignee_id:
            # Ordinary local edits remain available offline; publishing revalidates membership.
            attrs["owner_name"] = self.instance.owner_name
            return
        from .services import gitlab
        from .services.gitlab_sync import connection
        try:
            from .services.gitlab_repositories import destination
            config = destination(self.instance, attrs.get("_repository_id"))
            client = gitlab.GitLabClient(config)
            project_id = config.project_id or client.project()["id"]
            person = next((item for item in client.members(project_id) if item["id"] == assignee_id), None)
            user_id = config.user_id or client.get("/user")["id"]
        except gitlab.GitLabError as exc:
            raise serializers.ValidationError({"gitlab_assignee_id": str(exc)}) from exc
        if person is None:
            raise serializers.ValidationError({"gitlab_assignee_id": "Escolhe um utilizador disponível neste projeto GitLab."})
        if person["id"] == user_id:
            attrs.update(owner=Task.Owner.SELF, owner_name="", gitlab_assignee_id=None)
        else:
            attrs.update(owner_name=person["name"][:120], gitlab_assignee_id=person["id"])

    def update(self, instance, validated_data):
        from .services.gitlab import workflow
        from .services.gitlab_sync import queue_task, sync_lock
        from .services.gitlab_repositories import is_detached
        # Explicit description saves upload images before the edit transaction so uncertain
        # upload receipts survive validation/network failures and prevent blind retries.
        # A validated marker-only operation cannot introduce or change attachments.
        if not self.context.get("checklist_only") and hasattr(instance, "gitlab") and not is_detached(instance.gitlab.connection) and "/task-images/" in validated_data.get("description", ""):
            from .services import gitlab
            from .services.task_images import publish_description_images
            link = instance.gitlab
            if not link.connection.enabled or not gitlab.writes_enabled(link.connection) or not gitlab.has_token():
                raise serializers.ValidationError("Ativa a sincronização e a escrita GitLab para enviar as imagens da descrição.")
            client = gitlab.GitLabClient(link.connection, allow_writes=True)
            try:
                gitlab.validate_identity(link.connection, client.get("/user"))
                client.get(f"/projects/{link.project_id}/issues/{link.issue_iid}")
                validated_data["description"] = publish_description_images(validated_data["description"], client, link.project_id)
            except gitlab.GitLabError as exc:
                raise serializers.ValidationError(str(exc)) from exc
        with sync_lock, transaction.atomic():
            if "_repository_id" in validated_data:
                repository_id = validated_data.pop("_repository_id")
                if not hasattr(instance, "gitlab"):
                    from .services.gitlab_repositories import destination_id
                    if repository_id != destination_id(instance):
                        AppSetting.objects.filter(key=f"task_milestone_{instance.pk}").delete()
                    if repository_id is None:
                        AppSetting.objects.filter(key=f"task_gitlab_repository_{instance.pk}").delete()
                    else:
                        AppSetting.objects.update_or_create(key=f"task_gitlab_repository_{instance.pk}", defaults={"value": repository_id})
            reminder_offset = validated_data.pop("reminder_offset_minutes", None)
            reminder_repeat = validated_data.pop("reminder_repeat_minutes", None)
            previous_reminder = self._latest_reminder(instance)
            previous_offset = self.get_reminder_minutes_before(instance)
            time_entry = validated_data.pop("time_entry", None)
            if "_local_milestone" in validated_data:
                planning = validated_data.pop("_local_milestone")
                validated_data.pop("milestone_id", None)
                if planning:
                    AppSetting.objects.update_or_create(key=f"task_milestone_{instance.pk}", defaults={"value": planning})
                else:
                    AppSetting.objects.filter(key=f"task_milestone_{instance.pk}").delete()
            # Reuse the existing durable outbox; changing an assignee needs no schema change.
            if "_gitlab_assignees" in validated_data:
                link = instance.gitlab
                link.pending["assignees"] = validated_data.pop("_gitlab_assignees")
                link.save(update_fields=["pending"])
            # Remote-only metadata is durable in the same pending JSON as other edits.
            if "milestone_id" in validated_data:
                link = instance.gitlab
                link.pending["milestone_id"] = validated_data.pop("milestone_id")
                link.save(update_fields=["pending"])
            instance = super().update(instance, validated_data)
            if "status" in validated_data:
                instance.completed_at = (instance.completed_at or timezone.now()) if instance.status == "done" else None
                instance.save(update_fields=["completed_at"])
                if instance.status == "done":
                    # Remove only task memberships; keep the reusable label catalogue.
                    instance.tags.remove(*instance.tags.filter(name__in=workflow(instance.gitlab.connection if hasattr(instance, "gitlab") else None).get("primary_labels", [])))
                if instance.status in {Task.Status.DONE, Task.Status.CANCELLED}:
                    instance.reminders.update(status=Reminder.Status.CANCELLED)
            if reminder_offset is not None or reminder_repeat is not None or "due_at" in validated_data:
                instance.due_is_ambiguous = False
                instance.save(update_fields=["due_is_ambiguous"])
                instance.reminders.exclude(status=Reminder.Status.CANCELLED).update(status=Reminder.Status.CANCELLED)
                if instance.due_at and instance.status not in {Task.Status.DONE, Task.Status.CANCELLED}:
                    Reminder.schedule_for(instance, minutes_before=reminder_offset if reminder_offset is not None else previous_offset if previous_offset is not None else 15,
                                          repeat_minutes=reminder_repeat if reminder_repeat is not None else previous_reminder.repeat_interval_minutes if previous_reminder else 0)
            if time_entry is not None:
                TaskTimeEntry.objects.create(task=instance, **time_entry)
            queue_task(instance)
            return instance

    @staticmethod
    def _latest_reminder(instance):
        if hasattr(instance, "display_reminders"):
            return instance.display_reminders[0] if instance.display_reminders else None
        return instance.reminders.exclude(status=Reminder.Status.CANCELLED).order_by("-created_at").first()

    def get_reminder_at(self, instance):
        reminder = self._latest_reminder(instance)
        return reminder.remind_at if reminder else None

    def get_reminder_status(self, instance):
        reminder = self._latest_reminder(instance)
        return reminder.status if reminder else None

    def get_reminder_notified_at(self, instance):
        reminder = self._latest_reminder(instance)
        return reminder.notified_at if reminder else None

    def get_reminder_minutes_before(self, instance):
        reminder = self._latest_reminder(instance)
        if not reminder or not instance.due_at:
            return None
        return max(0, round((instance.due_at - reminder.remind_at).total_seconds() / 60))

    def get_reminder_id(self, instance):
        reminder = self._latest_reminder(instance)
        return reminder.pk if reminder else None

    def get_reminder_repeat_interval_minutes(self, instance):
        reminder = self._latest_reminder(instance)
        return reminder.repeat_interval_minutes if reminder else 0

    def get_reminder_silenced_at(self, instance):
        reminder = self._latest_reminder(instance)
        return reminder.silenced_at if reminder else None

    def get_reminder_next_at(self, instance):
        reminder = self._latest_reminder(instance)
        if not reminder or reminder.silenced_at:
            return None
        return reminder.next_notify_at or (reminder.remind_at if reminder.status != Reminder.Status.NOTIFIED else None)

    class Meta:
        model = Task
        fields = "__all__"
        read_only_fields = ("creation_source",)


class ProcessingJobSerializer(serializers.ModelSerializer):
    class Meta:
        model = ProcessingJob
        fields = "__all__"


class ReminderSerializer(serializers.ModelSerializer):
    task_title = serializers.CharField(source="task.title", read_only=True)
    task_status = serializers.CharField(source="task.status", read_only=True)
    repeat_interval_minutes = serializers.IntegerField(min_value=0, max_value=10080, required=False)

    class Meta:
        model = Reminder
        fields = "__all__"


class AppSettingSerializer(serializers.ModelSerializer):
    def validate(self, attrs):
        """Validate task view preferences on direct setting writes as well as upserts."""
        key = attrs.get("key", self.instance.key if self.instance else None)
        from .services.task_defaults import validate_preference_setting
        validate_preference_setting(key or "", attrs.get("value", self.instance.value if self.instance else None))
        return attrs

    class Meta:
        model = AppSetting
        fields = "__all__"


class ActiveListeningLogSerializer(serializers.ModelSerializer):
    class Meta:
        model = ActiveListeningLog
        fields = "__all__"


class ProjectSerializer(serializers.ModelSerializer):
    class Meta:
        model = Project
        fields = "__all__"


class TagSerializer(serializers.ModelSerializer):
    is_gitlab = serializers.SerializerMethodField()

    def get_is_gitlab(self, obj):
        """Expose remote ownership to protect imported labels in local controls."""
        return obj.gitlab_labels.exists()

    def validate_name(self, value):
        if self.instance and value != self.instance.name and self.instance.gitlab_labels.exists():
            raise serializers.ValidationError("As etiquetas importadas são geridas no catálogo GitLab.")
        return value

    def validate_color(self, value):
        import re
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", value):
            raise serializers.ValidationError("Usa uma cor hexadecimal #RRGGBB.")
        return value

    class Meta:
        model = Tag
        fields = "__all__"
