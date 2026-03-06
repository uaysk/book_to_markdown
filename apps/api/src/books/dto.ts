import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';

export class CreateBookDto {
  @ApiProperty()
  @IsString()
  title!: string;
}

export class SearchBookDto {
  @ApiProperty()
  @IsString()
  query!: string;

  @ApiPropertyOptional({ enum: ['keyword', 'semantic'] })
  @IsOptional()
  @IsIn(['keyword', 'semantic'])
  mode?: 'keyword' | 'semantic';
}
