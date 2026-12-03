import { Module } from '@nestjs/common';
import { AiEngineModule } from '../../integrations/ai-engine/ai-engine.module';
import { IamModule } from '../iam/iam.module';
import { MeetingConfig } from './meeting.config';
import { MeetingController } from './meeting.controller';
import { MeetingJavisInternalController } from './meeting-javis-internal.controller';
import { MeetingJavisVoiceService } from './meeting-javis-voice.service';
import { MeetingMedia } from './meeting.media';
import { MeetingRepository } from './meeting.repository';
import { MeetingService } from './meeting.service';

@Module({
  imports: [IamModule, AiEngineModule],
  controllers: [MeetingController, MeetingJavisInternalController],
  providers: [
    MeetingConfig,
    MeetingMedia,
    MeetingRepository,
    MeetingService,
    MeetingJavisVoiceService,
  ],
})
export class MeetingModule {}
