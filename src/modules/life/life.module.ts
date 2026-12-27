import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EduModule } from '../edu/edu.module';
import { LifeController } from './life.controller';
import { LifeService } from './life.service';

@Module({
  imports: [AuthModule, EduModule],
  controllers: [LifeController],
  providers: [LifeService],
})
export class LifeModule {}
