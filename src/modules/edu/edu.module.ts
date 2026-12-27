import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CatalogController, FamilyController } from './edu.controller';
import { EduService } from './edu.service';
import { HomeworkService } from './homework.service';
import { HomeworkDeviceGuard } from './homework-device.guard';
import { HomeworkMacController } from './homework-device.controller';

@Module({
  imports: [AuthModule],
  controllers: [CatalogController, FamilyController, HomeworkMacController],
  providers: [EduService, HomeworkService, HomeworkDeviceGuard],
  exports: [HomeworkService, HomeworkDeviceGuard],
})
export class EduModule {}
