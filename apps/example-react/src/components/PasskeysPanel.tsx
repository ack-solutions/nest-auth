/**
 * The signed-in user's passkeys: add one, rename, remove.
 */
import { useCallback, useEffect, useState } from 'react';
import {
    Alert, Box, Button, Chip, CircularProgress, IconButton, List, ListItem, ListItemText, TextField, Typography,
} from '@mui/material';
import { Delete as DeleteIcon, Fingerprint as FingerprintIcon } from '@mui/icons-material';
import { useSnackbar } from 'notistack';
import { usePasskey } from '@ackplus/nest-auth-react';
import type { IPasskey } from '@ackplus/nest-auth-client';

export default function PasskeysPanel() {
    const { enqueueSnackbar } = useSnackbar();
    const { isSupported, register, list, remove } = usePasskey();
    const [passkeys, setPasskeys] = useState<IPasskey[] | null>(null);
    const [label, setLabel] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        try {
            setPasskeys(await list());
        } catch (err: any) {
            setError(err?.code === 'PASSKEY_NOT_ENABLED' ? 'Passkeys are not enabled on this server.' : err?.message ?? 'Could not load passkeys.');
            setPasskeys([]);
        }
    }, [list]);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const onAdd = async () => {
        setError(null);
        setBusy(true);
        try {
            await register({ label: label.trim() || undefined });
            setLabel('');
            enqueueSnackbar('Passkey added', { variant: 'success' });
            await refresh();
        } catch (err: any) {
            if (err?.name !== 'NotAllowedError' && err?.name !== 'AbortError') {
                setError(err?.message ?? 'Could not add the passkey.');
            }
        } finally {
            setBusy(false);
        }
    };

    const onRemove = async (id: string) => {
        setError(null);
        try {
            const res = await remove(id);
            enqueueSnackbar(`Passkey removed${res.revokedSessions ? ` (${res.revokedSessions} session ended)` : ''}`, { variant: 'success' });
            await refresh();
        } catch (err: any) {
            setError(err?.message ?? 'Could not remove the passkey.');
        }
    };

    return (
        <Box>
            <Typography variant="h6" gutterBottom>
                Passkeys
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                Sign in with your fingerprint, face or a security key. No password, and nothing to phish.
            </Typography>

            {!isSupported && <Alert severity="info" sx={{ mb: 2 }}>This browser can&apos;t create passkeys.</Alert>}
            {error && <Alert severity="error" sx={{ mb: 2 }} data-testid="passkey-error">{error}</Alert>}

            {passkeys === null ? (
                <CircularProgress size={24} />
            ) : passkeys.length === 0 ? (
                <Typography variant="body2" color="text.secondary" data-testid="passkey-empty">
                    No passkeys yet.
                </Typography>
            ) : (
                <List dense data-testid="passkey-list">
                    {passkeys.map((p) => (
                        <ListItem
                            key={p.id}
                            divider
                            secondaryAction={
                                <IconButton edge="end" aria-label={`Remove ${p.label ?? 'passkey'}`} onClick={() => void onRemove(p.id)}>
                                    <DeleteIcon />
                                </IconButton>
                            }
                        >
                            <FingerprintIcon sx={{ mr: 2 }} color="action" />
                            <ListItemText
                                primary={p.label ?? 'Passkey'}
                                secondary={`Added ${new Date(p.createdAt).toLocaleDateString()}${p.lastUsedAt ? ` · last used ${new Date(p.lastUsedAt).toLocaleString()}` : ' · never used'}`}
                            />
                            {p.backedUp && <Chip size="small" label="Synced" sx={{ mr: 4 }} />}
                        </ListItem>
                    ))}
                </List>
            )}

            <Box sx={{ display: 'flex', gap: 2, mt: 3, alignItems: 'center', flexWrap: 'wrap' }}>
                <TextField
                    size="small"
                    label="Name (optional)"
                    placeholder="MacBook"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    inputProps={{ maxLength: 120 }}
                />
                <Button
                    variant="contained"
                    startIcon={busy ? <CircularProgress size={18} color="inherit" /> : <FingerprintIcon />}
                    onClick={() => void onAdd()}
                    disabled={!isSupported || busy}
                    data-testid="passkey-add"
                >
                    Add a passkey
                </Button>
            </Box>
        </Box>
    );
}
