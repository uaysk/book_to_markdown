import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SystemModule } from '../system/system.module';
import { AdminController } from './admin.controller';

@Module({
  imports: [AuthModule, SystemModule],
  controllers: [AdminController]
})
export class AdminModule {}
