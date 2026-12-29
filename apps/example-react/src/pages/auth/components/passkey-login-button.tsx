/**
 * "Sign in with a passkey" — no email or password: the passkey itself says who
 * the user is. Hidden when the browser can't show the passkey prompt, or the
 * server doesn't have passkeys turned on (`GET /auth/client-config`).
 */
import { useState } from 'react';
import { Alert, Button, CircularProgress, Divider } from '@mui/material';
import { Fingerprint as FingerprintIcon } from '@mui/icons-material';
import { useClientConfig, usePasskey } from '@ackplus/nest-auth-react';

export function PasskeyLoginButton({ disabled }: { disabled?: boolean }) {
    const { isSupported, login } = usePasskey();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // Shown only when the browser can do it AND the server has passkeys on.
    const { config } = useClientConfig();
    if (!isSupported || !config?.passkey?.enabled) return null;

    const onClick = async () => {
        setError(null);
        setBusy(true);
        try {
            await login();
        } catch (err: any) {
            // The user closing the prompt is not an error worth showing.
            if (err?.name !== 'NotAllowedError' && err?.name !== 'AbortError') {
                setError(err?.message ?? 'Could not sign in with a passkey.');
            }
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <Divider sx={{ my: 2 }}>or</Divider>
            {error && (
                <Alert severity="error" sx={{ mb: 2 }}>
                    {error}
                </Alert>
            )}
            <Button
                fullWidth
                variant="outlined"
                startIcon={busy ? <CircularProgress size={18} /> : <FingerprintIcon />}
                onClick={onClick}
                disabled={disabled || busy}
                data-testid="passkey-login"
            >
                Sign in with a passkey
            </Button>
        </>
    );
}
