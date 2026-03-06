import { Body, Controller, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import { UserRole } from '@book2md/shared';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { Roles } from '../common/roles.decorator';
import { RolesGuard } from '../common/roles.guard';
import { SystemService } from '../system/system.service';

class UpdateOcrModelDto {
  @IsString()
  modelId!: string;
}

class UpdateEmbeddingModelDto {
  @IsString()
  modelId!: string;
}

@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AdminController {
  constructor(private readonly systemService: SystemService) {}

  @Put('system/settings/ocr-model')
  @Roles(UserRole.ADMIN)
  async updateOcrModel(@Body() dto: UpdateOcrModelDto, @Req() req: { user: { sub: string } }) {
    return this.systemService.setDefaultOcrModel(dto.modelId, req.user.sub);
  }

  @Put('system/settings/embedding-model')
  @Roles(UserRole.ADMIN)
  async updateEmbeddingModel(
    @Body() dto: UpdateEmbeddingModelDto,
    @Req() req: { user: { sub: string } }
  ) {
    return this.systemService.setEmbeddingModel(dto.modelId, req.user.sub);
  }

  @Post('system/models/probe-vlm')
  @Roles(UserRole.ADMIN)
  async probeVlmModels() {
    return this.systemService.probeVlmModels();
  }
}
