import { SetMetadata, UseGuards, applyDecorators } from '@nestjs/common';
import { RateLimitGuard } from '../guards/rate-limit.guard';
import { RATE_LIMIT_BUCKET_KEY } from '../../auth.constants';
import { RateLimitBucketName } from '../interfaces/rate-limit.interface';

/** Metadata key for a route's own key function (`@RateLimit(bucket, { key })`). */
export const RATE_LIMIT_KEY_FN = 'nest_auth:rate_limit_key_fn';

export interface RateLimitRouteOptions {
    /**
     * What to count this route by, instead of the email / phone in the body:
     * a query value, a route param, a header. Return a string to use it;
     * return nothing to fall back to the default (the signed-in user, else the
     * body's email / phone, else the IP).
     *
     * @example
     * ```ts
     * @Get('lookup')
     * @RateLimit('lookup', { key: (req) => req.query.code as string })
     * ```
     */
    key?: (req: any) => string | undefined | null;
}

/**
 * Tag a route with a named rate-limit bucket and attach the RateLimitGuard.
 * A no-op unless `security.rateLimit.enabled` is set by the consumer.
 *
 * `bucket` is a built-in name or one your app declares in
 * `security.rateLimit.buckets`; a name that is neither fails at boot. Each name
 * has its own counter, so give your own routes their own bucket rather than
 * borrowing a built-in one.
 *
 * By default a request is counted by its IP and by an identifier: the email /
 * phone in the body, else the signed-in user. Pass `{ key }` to name your own.
 *
 * @example
 * ```ts
 * @Post('login')
 * @RateLimit('login')
 * login() { ... }
 *
 * // security.rateLimit.buckets: { lookup: { windowMs: 60_000, max: 20 } }
 * @Post('lookup')
 * @RateLimit('lookup')
 * lookup() { ... }
 * ```
 */
export function RateLimit(bucket: RateLimitBucketName, options?: RateLimitRouteOptions) {
    return applyDecorators(
        SetMetadata(RATE_LIMIT_BUCKET_KEY, bucket),
        SetMetadata(RATE_LIMIT_KEY_FN, options?.key),
        UseGuards(RateLimitGuard),
    );
}
