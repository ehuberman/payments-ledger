import { Module } from '@nestjs/common';
import { TriageTools } from './triage-tools';

@Module({
  providers: [TriageTools],
  exports: [TriageTools],
})
export class DisputeAgentModule {}
