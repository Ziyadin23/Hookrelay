import { ApiProperty } from '@nestjs/swagger';

/** The body of an answer that is not a success. */
export class ErrorResponse {
  /** The status code again. */
  statusCode: number;

  /** What was wrong. A request that fails validation gets a list, one line for each problem. */
  @ApiProperty({
    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
  })
  message: string | string[];

  /** The status in words, such as "Not Found". A few answers come without it. */
  error?: string;
}
