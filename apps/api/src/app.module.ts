import { Module } from '@nestjs/common';
import { AdminModule } from './admin/admin.module';
import { AuthModule } from './auth/auth.module';
import { BooksModule } from './books/books.module';
import { UploadsModule } from './uploads/uploads.module';
import { SystemModule } from './system/system.module';

@Module({
  imports: [AuthModule, BooksModule, UploadsModule, SystemModule, AdminModule]
})
export class AppModule {}
