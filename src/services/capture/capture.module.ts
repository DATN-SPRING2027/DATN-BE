import { WorkReportReminderService } from './application/work-report-reminder.service';
import { WorkReportReminderMailer } from './application/work-report-reminder.mailer';
import { Module } from '@nestjs/common';
import { RuntimeConfigModule } from '../../config/runtime-config.module';
import { CaptureApplicationService } from './application/capture.service';
import { CaptureController } from './controllers/capture.controller';
import { WorkNotesController } from './controllers/work-notes.controller';
import { CaptureInfrastructureModule } from './infrastructure/capture.infrastructure.module';
import { WorkNotesAuthorizationService } from './application/work-notes-authorization.service';
import { WorkNotesService } from './application/work-notes.service';
import { HandoverCaptureSourceService } from './application/handover-capture-source.service';
import { WorkReportOverdueScheduler } from './application/work-report-overdue.scheduler';
import { ProjectReportRosterService } from '../iam/application/projects/project-report-roster.service';
import { IamInfrastructureModule } from '../iam/infrastructure/iam.infrastructure.module';
import { NotificationModule } from '../notification/notification.module';
import { WorkNoteAgentController } from './controllers/work-note-agent.controller';
import { WorkNoteAgentDraftsService } from './application/work-note-agent/work-note-agent-drafts.service';
import { WorkNoteAgentModel } from './infrastructure/ai/work-note-agent.model';
import { WorkNoteEditorService } from './application/work-note-agent/work-note-editor.service';
import { WorkNoteEditorController } from './controllers/work-note-editor.controller';
import { WorkNoteAssessmentController } from './controllers/work-note-assessment.controller';
import { WorkNoteAssessmentService } from './application/work-note-agent/work-note-assessment.service';
import { WorkReportAiController } from './controllers/work-report-ai.controller';
import { WorkReportEmbeddingClient } from './application/work-report-ai/work-report-embedding.client';
import { WorkReportLlmClient } from './application/work-report-ai/work-report-llm.client';
import { WorkReportEvidenceCollector } from './application/work-report-ai/work-report-evidence.collector';
import { WorkReportDraftSynthesizer } from './application/work-report-ai/work-report-draft.synthesizer';
import { WorkReportDriftVerifier } from './application/work-report-ai/work-report-drift.verifier';
import { WorkReportPeriodPulseService } from './application/work-report-ai/work-report-period-pulse.service';
import { WorkReportAiService } from './application/work-report-ai/work-report-ai.service';

@Module({
  imports: [
    RuntimeConfigModule,
    IamInfrastructureModule.register(),
    CaptureInfrastructureModule.register(),
    NotificationModule,
  ],
  controllers: [
    CaptureController,
    WorkReportAiController,
    WorkNotesController,
    WorkNoteAgentController,
    WorkNoteEditorController,
    WorkNoteAssessmentController,
  ],
  providers: [
    CaptureApplicationService,
    WorkNotesAuthorizationService,
    WorkReportEmbeddingClient,
    WorkReportLlmClient,
    WorkReportEvidenceCollector,
    WorkReportDraftSynthesizer,
    WorkReportDriftVerifier,
    WorkReportPeriodPulseService,
    WorkReportAiService,
    WorkNotesService,
    WorkNoteAgentDraftsService,
    WorkNoteAgentModel,
    WorkNoteEditorService,
    WorkNoteAssessmentService,
    HandoverCaptureSourceService,
    ProjectReportRosterService,
    WorkReportOverdueScheduler,
    WorkReportReminderService,
    WorkReportReminderMailer,
  ],
  exports: [
    WorkNotesService,
    WorkReportAiService,
    HandoverCaptureSourceService,
  ],
})
export class CaptureModule {}
