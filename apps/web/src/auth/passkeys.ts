import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api } from '../api/client';

/** Passkey flows against /api/auth (spec FR-1, FR-2). */
interface Started<T> {
  challengeId: string;
  options: T;
}

export async function signInWithPasskey(): Promise<void> {
  const started = await api<Started<PublicKeyCredentialRequestOptionsJSON>>(
    '/auth/passkey/login/options',
    { body: {} },
  );
  const response = await startAuthentication({ optionsJSON: started.options });
  await api('/auth/passkey/login/verify', {
    body: { challengeId: started.challengeId, response },
  });
}

/**
 * Registers a passkey: the first one with the bootstrap token (returns the
 * recovery codes, shown once), or another one for the signed-in User.
 */
export async function registerPasskey(
  input: { bootstrapToken?: string; displayName?: string; nickname?: string } = {},
): Promise<string[] | undefined> {
  const { nickname, ...optionsBody } = input;
  const started = await api<Started<PublicKeyCredentialCreationOptionsJSON>>(
    '/auth/passkey/register/options',
    { body: optionsBody },
  );
  const response = await startRegistration({ optionsJSON: started.options });
  const result = await api<{ registered: true; recoveryCodes?: string[] }>(
    '/auth/passkey/register/verify',
    { body: { challengeId: started.challengeId, response, ...(nickname ? { nickname } : {}) } },
  );
  return result.recoveryCodes;
}

export function signInWithRecoveryCode(code: string) {
  return api<{ signedIn: true; recoveryCodesLeft: number }>('/auth/recovery', {
    body: { code },
  });
}

/** A Spanish message for a failed first-time setup (bootstrap token). */
export function bootstrapErrorMessage(error: unknown): string {
  if (error instanceof Error && 'status' in error) {
    const status = (error as { status: number }).status;
    if (status === 409) {
      return 'La cuenta ya está configurada. Volvé e ingresá con tu passkey o con un código de recuperación.';
    }
    if (status === 401) {
      return 'El token no coincide, o el servidor no tiene un token de configuración válido (32 caracteres o más).';
    }
  }
  return authErrorMessage(error);
}

/** A Spanish message for a failed auth attempt. */
export function authErrorMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'InvalidStateError') {
    return 'Este dispositivo ya tiene una passkey registrada.';
  }
  if (error instanceof Error && error.name === 'NotAllowedError') {
    return 'Se canceló o venció el pedido de la passkey.';
  }
  if (error instanceof Error && 'status' in error) {
    const status = (error as { status: number }).status;
    if (status === 429) return 'Demasiados intentos. Probá de nuevo en unos minutos.';
    if (status === 401) return 'No pudimos verificarte.';
    if (status === 409) return 'Esa cuenta ya está configurada.';
  }
  return 'Algo salió mal. Probá de nuevo.';
}
