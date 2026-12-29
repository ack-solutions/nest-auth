/**
 * App Module
 * 
 * Main application module that integrates @ackplus/nest-auth for authentication.
 * This example demonstrates a production-grade setup with:
 * - Full NestAuthModule configuration with all features enabled
 * - Proper module separation (auth, users, sessions, profiles)
 * - Database configuration for session and user persistence
 */

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { NestAuthModule } from '@ackplus/nest-auth';
import { SessionStorageType } from '@ackplus/nest-auth';
import { NestAuthMFAMethodEnum, TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { buildDatabaseConfig } from './database.config';
import { DevCodeLogger } from './dev/dev-code-logger';
import { PlatformModule } from './platform/platform.module';
import { SessionsModule } from './sessions/sessions.module';
import { ProfileModule } from './profile/profile.module';
import { UserModule } from './user/user.module';

enum RoleGuardEnum {
  WEB = 'web',
  ADMIN = 'admin',
  PORTAL = 'portal',
  // Dedicated namespace for platform-level (super-admin) roles, isolated from
  // tenant-user roles. See src/platform/ for the platform-admin portal.
  PLATFORM = 'platform',
}

/**
 * Tenant config driven by the `TENANT_MODE` env var so the demo can be booted in
 * any of the three multi-tenancy modes without code changes:
 *   - `disabled` (default) — single-tenant; tenantId is rejected.
 *   - `shared`             — global users that can join multiple tenants (switchTenant).
 *   - `isolated`           — users scoped per tenant (same email allowed per tenant).
 *     Set `TENANT_DISCOVER_ON_LOGIN=true` to let login omit the tenant
 *     (`tenant.discoverOnLogin`); `TENANT_DISCOVER_MAX` caps the tenants checked.
 */
function buildTenantConfig() {
  const mode = (process.env.TENANT_MODE || 'disabled').toLowerCase();
  if (mode === 'shared') {
    return { enabled: true, mode: TenantModeEnum.SHARED };
  }
  if (mode === 'isolated') {
    const discover = process.env.TENANT_DISCOVER_ON_LOGIN === 'true';
    const max = Number(process.env.TENANT_DISCOVER_MAX);
    return {
      enabled: true,
      mode: TenantModeEnum.ISOLATED,
      ...(discover ? { discoverOnLogin: Number.isFinite(max) && max > 0 ? { maxTenants: max } : true } : {}),
    };
  }
  return { enabled: false };
}

@Module({
  imports: [
    /**
     * Event Emitter Module
     * Required for auth events (login, logout, password change, etc.)
     * Enables event-driven architecture for audit logging, notifications, etc.
     */
    EventEmitterModule.forRoot(),

    /**
     * TypeORM Database Module
     * Configures the database connection for auth + app entities.
     * Defaults to Postgres; uses portable in-memory SQLite when
     * `DB_DRIVER=sqlite` or `NODE_ENV=test` (see `database.config.ts`).
     */
    TypeOrmModule.forRoot(buildDatabaseConfig()),


    NestAuthModule.forRoot({
      /**
       * Make auth services globally available
       * This allows injecting auth services anywhere without importing the module
       */
      isGlobal: true,

      /**
       * Application name - used in MFA setup (Google Authenticator display)
       */
      appName: 'NestAuth Example',

      // JWT Configuration now lives under `session`

      emailAuth: {
        enabled: true,
      },
      phoneAuth: {
        enabled: true,
      },

      // Social login — each provider is enabled ONLY when its credentials are
      // present in the environment, so the demo runs fine without them. See
      // OAUTH-TESTING.md for how to obtain credentials and run a live test.
      ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: process.env.GOOGLE_CLIENT_ID,
              clientSecret: process.env.GOOGLE_CLIENT_SECRET,
              redirectUri:
                process.env.GOOGLE_REDIRECT_URI ||
                'http://localhost:4200/auth/google/callback',
            },
          }
        : {}),
      ...(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
        ? {
            github: {
              clientId: process.env.GITHUB_CLIENT_ID,
              clientSecret: process.env.GITHUB_CLIENT_SECRET,
              redirectUri:
                process.env.GITHUB_REDIRECT_URI ||
                'http://localhost:4200/auth/github/callback',
            },
          }
        : {}),

      // Apple — native "Sign in with Apple" verifies an identityToken against
      // Apple's JWKS. APPLE_AUDIENCES is a comma-separated list (web Service ID
      // + iOS Bundle ID). APPLE_JWKS_URL is for tests only.
      ...(process.env.APPLE_CLIENT_ID
        ? {
            apple: {
              clientId: process.env.APPLE_CLIENT_ID,
              audiences: (process.env.APPLE_AUDIENCES || process.env.APPLE_CLIENT_ID)
                .split(',')
                .map((a) => a.trim())
                .filter(Boolean),
              ...(process.env.APPLE_JWKS_URL ? { jwksUrl: process.env.APPLE_JWKS_URL } : {}),
            } as any,
          }
        : {}),

      passwordless: {
        enabled: true,
        allowSignUp: true,
      },

      // Passkeys (WebAuthn). On for local development: `localhost` is a valid
      // relying-party id, and the origins are the example front ends. In
      // production set PASSKEY_RP_ID to your domain and PASSKEY_ORIGINS to the
      // exact origins the app is served from.
      // In production they are on only when PASSKEY_RP_ID is set: the localhost
      // defaults below are for development and must never ship.
      ...(process.env.NODE_ENV === 'test' ||
      process.env.PASSKEY_ENABLED === 'false' ||
      (process.env.NODE_ENV === 'production' && !process.env.PASSKEY_RP_ID)
        ? {}
        : {
            passkey: {
              enabled: true,
              rpId: process.env.PASSKEY_RP_ID || 'localhost',
              origins: (process.env.PASSKEY_ORIGINS || 'http://localhost:4200,http://localhost:3001,http://localhost:5173')
                .split(',')
                .map((o) => o.trim())
                .filter(Boolean),
            },
          }),

      otp: {
        codeExpiresIn: '15m',
        length: 6,
        format: 'numeric',
      },

      /**
       * Session configuration
       * Controls session behavior
       */
      session: {
        // Storage type for sessions
        storageType: SessionStorageType.DATABASE,
        // Access token delivery method
        // - 'header': Return tokens in response body, client sends in Authorization header
        // - 'cookie': Set tokens in httpOnly cookies (more secure for web)
        accessTokenType: null,
        jwt: {
          secret: process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-in-production',
        },
        // Access token TTL (drives JWT `exp` for access tokens)
        accessTokenValidity: '1m',
        // Refresh token TTL (drives JWT `exp` for refresh tokens)
        refreshTokenValidity: '7d',
        // Maximum concurrent sessions per user (0 = unlimited)
        maxSessionsPerUser: 5,
        // Extend session on activity
        slidingExpiration: false,
        cookieOptions: {
          // Use secure cookies in production (requires HTTPS)
          secure: process.env.NODE_ENV === 'production',
          // Same-site policy for CSRF protection
          sameSite: 'lax',
          // HTTP-only prevents JavaScript access to cookies
          httpOnly: true,
        },
      },

      tenant: buildTenantConfig(),

      // Only these guards can be used for roles/permissions. Admin UI shows them in a dropdown; to add more, extend RoleGuardEnum and list here.
      roleGuards: Object.values(RoleGuardEnum),

      /**
       * Platform access — the first-class, cross-tenant super-admin mechanism
       * (a `NestAuthPlatformAccess` row per user; see src/platform/).
       *
       * `validate(request)` is the origin-lock: a user's platform roles are only
       * resolved into their session when this returns true. We gate on a header
       * the platform-admin portal sends, so a leaked token from a normal tenant
       * origin can NOT be used as a platform-god token. Returns false for normal
       * tenant logins, so tenant RBAC is unaffected.
       */
      platformAccess: {
        enabled: true,
        validate: (request: any) => request?.headers?.['x-platform-portal'] === 'true',
      },

      /**
       * Multi-Factor Authentication (MFA) configuration
       * Supports TOTP (Google Authenticator), Email, and SMS
       */
      mfa: {
        enabled: true,
        // Allow users to toggle MFA on/off
        allowUserToggle: true,
        // Allow users to choose their preferred MFA method
        allowMethodSelection: true,
        // Available MFA methods (use enum values)
        methods: [NestAuthMFAMethodEnum.TOTP, NestAuthMFAMethodEnum.EMAIL, NestAuthMFAMethodEnum.SMS],
        // TOTP-specific settings
        trustedDeviceSecret: process.env.TRUSTED_DEVICE_SECRET || 'your-super-secret-trusted-device-secret-change-in-production',
        totp: {
          // Issuer name shown in authenticator app
          issuer: 'NestAuth Example',
          // Period in seconds (standard is 30)
          period: 30,
        },
      },

      /**
       * User registration settings
       */
      registration: {
        // Allow new users to register
        enabled: true,
        // Auto login after signup
        autoLoginAfterSignup: true,
      },

      /**
       * Debug logging (disable in production; also kept quiet under tests)
       */
      debug: {
        enabled: process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test',
      },

      adminConsole: {
        enabled: true,
        secretKey: process.env.ADMIN_CONSOLE_SECRET_KEY || 'cArX1qCWcih8JVk8P19HT0vTrXnR8HcFPMpzminV/XE=',
      },
    }),

    /**
     * Feature Modules
     * Separated by domain for clean architecture
     */
    SessionsModule,
    ProfileModule,
    UserModule,
    PlatformModule.register(),
  ],
  controllers: [AppController],
  providers: [AppService, DevCodeLogger],
})
export class AppModule { }
