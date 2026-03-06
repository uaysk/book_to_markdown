import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SystemService } from './system.service';

@ApiTags('system')
@Controller('system')
export class SystemController {
  constructor(private readonly systemService: SystemService) {}

  @Get('models/openai')
  async getOpenAiModels() {
    const models = await this.systemService.getOpenAiModelsWithCapabilities();
    return { models };
  }

  @Get('models/vlm')
  async getVlmModels() {
    const models = await this.systemService.getVlmModels();
    return { models };
  }

  @Get('settings')
  async getSettings() {
    return this.systemService.getSystemSettings();
  }

  @Get('health')
  async getHealth() {
    return this.systemService.getSystemHealth();
  }
}
