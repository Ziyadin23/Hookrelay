import { IsString, Length } from 'class-validator';
import { IsStorableText, OptionalNotNull } from '../../common/validation.js';

export class CreateApplicationDto {
  @IsString()
  @Length(1, 100)
  @IsStorableText()
  name: string;
}

export class UpdateApplicationDto {
  @OptionalNotNull()
  @IsString()
  @Length(1, 100)
  @IsStorableText()
  name?: string;
}
