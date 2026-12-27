import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CatalogController, FamilyController } from './edu.controller';
import { EduService } from './edu.service';

@Module({
  imports: [AuthModule],
  controllers: [CatalogController, FamilyController],
  providers: [EduService],
})
export class EduModule {}
