import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CreateCategoryDto {
  @ApiProperty({
    description: 'Category title',
    example: 'Floor',
    required: true,
  })
  @IsString()
  @IsNotEmpty()
  title: string;

  @ApiProperty({
    description: 'Category group (e.g. POSITION, BODY_PART, MOVEMENT)',
    example: 'POSITION',
    required: false,
  })
  @IsOptional()
  @IsString()
  group?: string;
}
