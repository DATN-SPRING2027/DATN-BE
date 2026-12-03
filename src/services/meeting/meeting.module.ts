import { Module } from '@nestjs/common';
import { IamModule } from '../iam/iam.module';
import { MeetingConfig } from './meeting.config';
import { MeetingController } from './meeting.controller';
import { MeetingMedia } from './meeting.media';
import { MeetingRepository } from './meeting.repository';
import { MeetingService } from './meeting.service';

@Module({
  imports: [IamModule],
  controllers: [MeetingController],
  providers: [MeetingConfig, MeetingMedia, MeetingRepository, MeetingService],
})
export class MeetingModule {}
