import { IsInt, IsString, Length, Max, Min } from 'class-validator';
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

export class RotateKeyDto {
  /**
   * For how long the replaced key keeps working, at most a week. Without it, or
   * with 0, it stops at once: that is what you want after a leak.
   */
  @OptionalNotNull()
  @IsInt()
  @Min(0)
  @Max(168)
  keepOldKeyHours?: number;
}
