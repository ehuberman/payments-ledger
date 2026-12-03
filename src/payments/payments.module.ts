import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { PaymentsService } from './payments.service';

@Module({
  imports: [LedgerModule],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
