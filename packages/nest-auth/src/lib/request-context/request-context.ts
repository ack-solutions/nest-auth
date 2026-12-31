import { AsyncLocalStorage } from 'async_hooks';
import { Request, Response } from 'express';
import { JWTTokenPayload, SessionPayload } from '../core/interfaces/token-payload.interface';
import { NestAuthUserAccess } from '../user/entities/user-access.entity';
import { NestAuthUserAccessStatusEnum } from '@ackplus/nest-auth-contracts';
import { FindOneOptions, IsNull } from 'typeorm';
import { NestAuthUser } from '../user/entities/user.entity';

export class RequestContext {

    private static storage = new AsyncLocalStorage<RequestContext>();

    readonly id: number;

    request: Request;

    response: Response;

    constructor(request: Request, response: Response) {
        this.id = Math.random();
        this.request = request;
        this.response = response;
    }

    public static create(
        request: Request,
        response: Response,
        next: () => void,
    ) {
        const context = new RequestContext(request, response);
        RequestContext.storage.run(context, () => next());
    }

    public static current(): RequestContext | undefined {
        return RequestContext.storage.getStore();
    }

    public static currentRequest(): Request | null {
        const requestContext = RequestContext.current();
        return requestContext ? requestContext.request : null;
    }

    public static currentTenantId(): string | null {
        const session = RequestContext.currentSession();
        return session ? session.data?.tenantId : null;
    }

    public static async currentUserAccess(findOptions?: FindOneOptions<NestAuthUserAccess>): Promise<NestAuthUserAccess | null> {
        const session = RequestContext.currentSession();
        if (!session?.userId) {
            return null;
        }
        const access = await NestAuthUserAccess.findOne({
            ...findOptions,
            where: {
                ...(findOptions?.where as object),
                userId: session.userId,
                tenantId: session.data?.tenantId || IsNull(),
                status: NestAuthUserAccessStatusEnum.ACTIVE,
            },
        });
        return access;
    }

    public static currentUserId(): string | null {
        const session = RequestContext.currentSession();
        return session ? session.userId : null;
    }

    public static async currentUser(findOptions?: FindOneOptions<NestAuthUser>): Promise<NestAuthUser | null> {
        const userId = RequestContext.currentUserId();
        if (!userId) {
            return null;
        }
        const user = await NestAuthUser.findOne({
            ...findOptions,
            where: {
                ...findOptions?.where,
                id: userId,
            },
        });
        return user;
    }

    public static getJwtTokenPayload(): JWTTokenPayload | null {
        const request = RequestContext.currentRequest();
        if (!request?.['user']) {
            return null;
        }
        return {
            id: request['user']?.sub,
            ...request['user']
        } as JWTTokenPayload;
    }

    public static currentSession(): SessionPayload | null {
        const request = RequestContext.currentRequest();
        return request ? request['session'] : null;
    }

    public static getDeviceInfo(): { deviceName: string; ipAddress: string; browser: string; userAgent: string } {
        const header = this.currentRequest()?.headers?.['user-agent'];
        return {
            deviceName: this.getDeviceName(),
            ipAddress: this.getIpAddress(),
            browser: this.getBrowser(),
            // The header as sent (bounded), so an app can show or parse it itself.
            // 255: the column's length on MySQL, MSSQL and Oracle. A longer value
            // (in-app webviews send them, and anyone can) failed the insert, and
            // with it the sign-in.
            userAgent: typeof header === 'string' ? header.slice(0, 255) : '',
        };
    }

    private static getDeviceName(): string {
        const request = this.currentRequest();
        if (!request) {
            return 'Unknown Device';
        }
        const userAgent = request.headers['user-agent'] || 'unknown';
        // Order matters: an Android header also says "Linux", and an iPad one
        // can say "Macintosh".
        if (userAgent.includes('Android')) {
            return 'Android';
        } else if (userAgent.includes('iPhone') || userAgent.includes('iPad') || userAgent.includes('iPod')) {
            return 'iOS';
        } else if (userAgent.includes('Windows')) {
            return 'Windows';
        } else if (userAgent.includes('Macintosh')) {
            return 'Mac';
        } else if (userAgent.includes('CrOS')) {
            return 'ChromeOS';
        } else if (userAgent.includes('Linux')) {
            return 'Linux';
        }
        return 'Unknown Device';
    }

    private static getBrowser(): string {
        const request = this.currentRequest();
        if (!request) {
            return 'unknown';
        }
        const userAgent = request.headers['user-agent'] || 'unknown';

        // Edge and Opera are built on Chromium and also say "Chrome": try them first.
        if (userAgent.includes('Edg/') || userAgent.includes('EdgA/') || userAgent.includes('EdgiOS/') || userAgent.includes('Edge/')) {
            return 'Edge';
        }
        if (userAgent.includes('OPR/') || userAgent.includes('Opera')) {
            return 'Opera';
        }
        // Chrome
        if (userAgent.includes('Chrome') && !userAgent.includes('Chromium')) {
            return 'Chrome';
        }
        // Firefox
        if (userAgent.includes('Firefox')) {
            return 'Firefox';
        }
        // Safari
        if (userAgent.includes('Safari') && !userAgent.includes('Chrome')) {
            return 'Safari';
        }
        // Edge
        if (userAgent.includes('Edg')) {
            return 'Edge';
        }
        // Opera
        if (userAgent.includes('Opera') || userAgent.includes('OPR')) {
            return 'Opera';
        }
        // Internet Explorer
        if (userAgent.includes('MSIE') || userAgent.includes('Trident/')) {
            return 'Internet Explorer';
        }
        // Brave
        if (userAgent.includes('Brave')) {
            return 'Brave';
        }

        return 'Unknown Browser';
    }

    private static getIpAddress(): string {
        const request = this.currentRequest();
        if (request) {
            return request.ip ||
                request.headers['x-forwarded-for']?.toString() ||
                request.connection.remoteAddress ||
                'unknown';
        }
        return 'unknown';
    }
}
