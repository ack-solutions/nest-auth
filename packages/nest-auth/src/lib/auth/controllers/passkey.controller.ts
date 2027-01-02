import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Patch, Post, UnauthorizedException, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Auth, Public, SkipEmailVerification, SkipMustChangePassword, ApiValidationError } from '../../core';
import { RateLimit } from '../../core/decorators/rate-limit.decorator';
import { RequestContext } from '../../request-context/request-context';
import { ERROR_CODES } from '../../auth.constants';
import { PasskeyService } from '../services/passkey.service';
import { TokenResponseInterceptor } from '../interceptors/token-response.interceptor';
import {
    NestAuthPasskeyLoginVerifyRequestDto,
    NestAuthPasskeyRegisterOptionsRequestDto,
    NestAuthPasskeyRegisterVerifyRequestDto,
    NestAuthPasskeyUpdateRequestDto,
} from '../dto/requests/passkey.request.dto';
import { NestAuthPasskeyDto, NestAuthPasskeyOptionsResponseDto, NestAuthPasskeyRemovedResponseDto } from '../dto/responses/passkey.response.dto';
import { AuthWithTokensResponseDto } from '../dto/responses/auth.response.dto';

/** Passkey (WebAuthn) routes. All answer `400 PASSKEY_NOT_ENABLED` unless `passkey.enabled` is set. */
@ApiTags('Passkeys')
@ApiValidationError('Invalid, expired or already used challenge, or a passkey that could not be verified.')
@Controller()
export class PasskeyController {
    constructor(private readonly passkeys: PasskeyService) { }

    private currentUserId(): string {
        const userId = RequestContext.currentUserId();
        if (!userId) {
            throw new UnauthorizedException({ message: 'Sign in first.', code: ERROR_CODES.UNAUTHORIZED });
        }
        return userId;
    }

    /**
     * The user allowed to change passkeys: fully signed in, in person.
     *
     * - A session that passed the password but not the MFA challenge is refused:
     *   a passkey added from it would then sign in without MFA.
     * - An API key is refused: a passkey is an interactive credential that would
     *   outlive the key.
     */
    private passkeyOwnerId(): string {
        const request: any = RequestContext.currentRequest();
        // The guard treats an MFA-pending session as nobody on these
        // optional-auth routes and leaves this mark.
        if (request?.mfaPending) {
            throw new ForbiddenException({ message: 'Finish the multi-factor sign-in first.', code: ERROR_CODES.MFA_REQUIRED });
        }
        const userId = this.currentUserId();
        if (request?.authType === 'api-key' || request?.accessKey) {
            throw new ForbiddenException({ message: 'Passkeys cannot be managed with an API key.', code: ERROR_CODES.ACCESS_DENIED });
        }
        const data: any = RequestContext.currentSession()?.data ?? {};
        if (data.isMfaEnabled && !data.isMfaVerified) {
            throw new ForbiddenException({ message: 'Finish the multi-factor sign-in first.', code: ERROR_CODES.MFA_REQUIRED });
        }
        return userId;
    }

    @ApiOperation({
        summary: 'Start registering a passkey',
        description: "For the signed-in user, or — with `acceptanceToken` — for the member accepting an invite (`invite.acceptWith: 'passkey'`). Returns WebAuthn creation options and a one-time `challengeId`.",
    })
    @ApiResponse({ status: 200, type: NestAuthPasskeyOptionsResponseDto })
    @HttpCode(200)
    @Auth(true)
    @RateLimit('passkeyOptions')
    @Post('passkey/register/options')
    async registerOptions(@Body() input: NestAuthPasskeyRegisterOptionsRequestDto) {
        return this.passkeys.registrationOptions(
            input?.acceptanceToken ? { acceptanceToken: input.acceptanceToken } : { userId: this.passkeyOwnerId() },
        );
    }

    @ApiOperation({
        summary: 'Finish registering a passkey',
        description: 'Checks the browser result against the challenge, the origin and the relying-party id. Signed in: returns the new passkey. With `acceptanceToken`: accepts the invite and signs the member in (same response as login).',
    })
    @ApiResponse({ status: 200, type: NestAuthPasskeyDto, description: 'Signed in: the new passkey. With an invite: a login response.' })
    @HttpCode(200)
    @Auth(true)
    @RateLimit('passkeyVerify')
    @UseInterceptors(TokenResponseInterceptor)
    @Post('passkey/register/verify')
    async registerVerify(@Body() input: NestAuthPasskeyRegisterVerifyRequestDto) {
        return this.passkeys.verifyRegistration({
            ...(input.acceptanceToken ? { acceptanceToken: input.acceptanceToken } : { userId: this.passkeyOwnerId() }),
            challengeId: input.challengeId,
            response: input.response,
            label: input.label,
        });
    }

    @ApiOperation({
        summary: 'Start a passkey sign-in',
        description: 'Returns WebAuthn request options and a one-time `challengeId`. Takes no identifier and answers the same for everyone: the passkey itself says who is signing in.',
    })
    @ApiResponse({ status: 200, type: NestAuthPasskeyOptionsResponseDto })
    @HttpCode(200)
    @Public()
    @RateLimit('passkeyOptions')
    @Post('passkey/login/options')
    async loginOptions() {
        return this.passkeys.authenticationOptions();
    }

    @ApiOperation({
        summary: 'Finish a passkey sign-in',
        description: 'Same response as POST /auth/login. `401 PASSKEY_VERIFICATION_FAILED` for an unknown passkey, a bad signature, a wrong origin or a signature counter that went back.',
    })
    @ApiResponse({ status: 200, type: AuthWithTokensResponseDto })
    @HttpCode(200)
    @Public()
    @RateLimit('passkeyVerify')
    @UseInterceptors(TokenResponseInterceptor)
    @Post('passkey/login/verify')
    async loginVerify(@Body() input: NestAuthPasskeyLoginVerifyRequestDto) {
        const response = await this.passkeys.verifyAuthentication(input);
        return { ...response, message: 'Login successful' };
    }

    @ApiOperation({ summary: "List the signed-in user's passkeys" })
    @ApiResponse({ status: 200, type: [NestAuthPasskeyDto] })
    @ApiBearerAuth('access-token')
    @Auth()
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Get('passkeys')
    async list() {
        return this.passkeys.listPasskeys(this.currentUserId());
    }

    @ApiOperation({ summary: 'Rename a passkey' })
    @ApiResponse({ status: 200, type: NestAuthPasskeyDto })
    @ApiBearerAuth('access-token')
    @Auth()
    @Patch('passkeys/:id')
    async rename(@Param('id') id: string, @Body() input: NestAuthPasskeyUpdateRequestDto) {
        return this.passkeys.renamePasskey(this.passkeyOwnerId(), id, input.label);
    }

    @ApiOperation({
        summary: 'Remove a passkey',
        description: 'Ends the sessions created with it. `400 PASSKEY_LAST_SIGN_IN_METHOD` when it is the only way to sign in to the account.',
    })
    @ApiResponse({ status: 200, type: NestAuthPasskeyRemovedResponseDto })
    @ApiBearerAuth('access-token')
    @Auth()
    @Delete('passkeys/:id')
    async remove(@Param('id') id: string) {
        return this.passkeys.removePasskey(this.passkeyOwnerId(), id);
    }
}
