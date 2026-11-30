import { createComponent, useBound, useLogger } from '@anupheaus/react-ui';
import type { ReactNode, MutableRefObject } from 'react';
import { useState, useEffect, useRef, useMemo } from 'react';
import { useAuthentication } from '@anupheaus/nexus/client';
import { DbsProvider } from '../providers/dbs';
import { ClientToServerSyncProvider, ClientToServerProvider } from '../providers/client-to-server';
import { ServerToClientProvider } from '../providers/server-to-client';
import { deriveKey } from './deriveKey';
import { saveEncryptionToSession, loadEncryptionFromSession, clearEncryptionFromSession } from './encryptionSessionCache';
import { clearGuestEncryption, loadGuestEncryption } from './guestEncryption';
import { createDbReadyWaitHandle } from './dbReadyWait';
import { keepEncryptionKey } from './keepEncryptionKey';
import { DB_READY_TIMEOUT_MS, MxdbReadyContext } from './MxdbReadyContext';
import type { MXDBCollection, MXDBError, MXDBSyncAmendment, MXDBSyncRejection } from '../../common';
import type { MXDBAccount, MXDBUser } from '../../common/models';
import type { MXDBRemoteAssistanceConfig } from '../remote-assistance/models';
import { RemoteAssistanceContext } from '../remote-assistance/RemoteAssistanceContext';

interface Props {
  appName: string;
  authMode: 'webauthn' | 'google-oauth';
  collections: MXDBCollection[];
  remoteAssistance?: MXDBRemoteAssistanceConfig;
  onPrfRef: MutableRefObject<
    ((userId: string, prfOutput: ArrayBuffer, accountId?: string) => void | Promise<void>) | undefined
  >;
  onError?(error: MXDBError): void;
  onSyncRejected?(rejections: MXDBSyncRejection[]): void;
  onSyncAmended?(amendments: MXDBSyncAmendment[]): void;
  onSignedIn?(user: MXDBUser): void;
  onSignedOut?(): void;
  children?: ReactNode;
}

// Google OAuth has no hardware-backed PRF so local data is unencrypted at rest.
// All-zero key distinguishes this from the dev-bypass pattern (0xde).
const GOOGLE_OAUTH_PLACEHOLDER_KEY = new Uint8Array(32).fill(0);

export const MXDBSyncInner = createComponent('MXDBSyncInner', ({
  appName,
  authMode,
  collections,
  remoteAssistance,
  onPrfRef,
  onError,
  onSyncRejected,
  onSyncAmended,
  onSignedIn,
  onSignedOut,
  children,
}: Props) => {
  const logger = useLogger('MXDBSyncInner');
  const { user, signOut } = useAuthentication<MXDBUser, MXDBAccount>();
  const [encryptionKey, setEncryptionKey] = useState<Uint8Array | undefined>();
  const [dbName, setDbName] = useState<string | undefined>();
  const channelRef = useRef<BroadcastChannel | null>(null);
  const prevUserRef = useRef<MXDBUser | undefined>(undefined);
  const reauthInProgressRef = useRef(false);
  const isDbReady = encryptionKey != null && dbName != null;
  const dbReadyWaitRef = useRef(createDbReadyWaitHandle(DB_READY_TIMEOUT_MS));
  dbReadyWaitRef.current.setIsDbReady(isDbReady);

  const waitForDbReady = useBound(() => dbReadyWaitRef.current.waitForDbReady());
  const getIsDbReady = useBound(() => dbReadyWaitRef.current.getIsDbReady());

  const mxdbReadyContext = useMemo(
    () => ({ waitForDbReady, getIsDbReady }),
    [waitForDbReady, getIsDbReady],
  );

  // Dev bypass (non-production only)
  useEffect(() => {
    if (process.env.NODE_ENV === 'production') return;
    const devJson =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(`mxdb:dev-auth:${appName}`)
        : null;
    if (devJson == null) return;
    try {
      const { userId } = JSON.parse(devJson) as { userId: string };
      logger.info('[dev] dev bypass auth');
      localStorage.removeItem(`mxdb:dev-auth:${appName}`);
      setDbName(userId);
      setEncryptionKey(new Uint8Array(32).fill(0xde));
    } catch {
      localStorage.removeItem(`mxdb:dev-auth:${appName}`);
    }
  }, []); // mount-only: appName is a stable prop

  // BroadcastChannel: cross-tab sign-out
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(`mxdb-auth-${appName}`);
    channelRef.current = channel;
    channel.onmessage = ({ data }: MessageEvent<{ type: string; userId?: string }>) => {
      if (data?.type === 'signed-out') {
        if (data.userId) {
          clearEncryptionFromSession(appName, data.userId);
          clearGuestEncryption(appName, data.userId);
        }
        setEncryptionKey(undefined);
        setDbName(undefined);
      }
    };
    return () => {
      channel.close();
      channelRef.current = null;
    };
  }, [appName]);

  // WebAuthn only: wire the PRF handler — called by socket-api after the passkey ceremony
  useEffect(() => {
    if (authMode !== 'webauthn') return;
    onPrfRef.current = async (userId: string, prfOutput: ArrayBuffer, accountId?: string) => {
      try {
        const key = await deriveKey(prfOutput);
        const signedInDbName = accountId ?? userId;
        // Cache the derived key so page refreshes can restore it from session without a
        // new WebAuthn ceremony (session cookie handles re-auth; PRF handles encryption).
        saveEncryptionToSession(appName, userId, key, signedInDbName);
        setEncryptionKey(current => keepEncryptionKey(current, key));
        setDbName(signedInDbName);
        reauthInProgressRef.current = false;
      } catch (err) {
        reauthInProgressRef.current = false;
        onError?.({
          code: 'ENCRYPTION_FAILED',
          message: err instanceof Error ? err.message : 'Key derivation failed',
          severity: 'fatal',
          originalError: err,
        });
      }
    };
    return () => {
      onPrfRef.current = undefined;
    };
  }, [authMode, onPrfRef, onError, appName]);

  // React to user state changes
  useEffect(() => {
    const prev = prevUserRef.current;
    prevUserRef.current = user;

    if (user == null && prev != null) {
      clearEncryptionFromSession(appName, prev.id);
      clearGuestEncryption(appName, prev.id);
      setEncryptionKey(undefined);
      setDbName(undefined);
      channelRef.current?.postMessage({ type: 'signed-out', userId: prev.id });
      onSignedOut?.();
      return;
    }

    if (user != null && prev == null) {
      onSignedIn?.(user);
      if (authMode === 'google-oauth') {
        // Google OAuth: no PRF ceremony — mount DbsProvider immediately on sign-in
        setDbName(user.id);
        setEncryptionKey(GOOGLE_OAUTH_PLACEHOLDER_KEY);
      } else {
        // WebAuthn: restore the PRF-derived encryption key from session cache so a page
        // refresh doesn't require a new passkey ceremony (session cookie handles re-auth).
        // A guest session (signed in without a passkey) has no PRF: it opens with the key it stored.
        const cached = loadEncryptionFromSession(appName, user.id) ?? loadGuestEncryption(appName, user.id);
        if (cached != null) {
          // Usually the same key the PRF handler has just applied (it saved it here) — keep that
          // instance so the database isn't rebuilt mid-sync (see keepEncryptionKey).
          setEncryptionKey(current => keepEncryptionKey(current, cached.key));
          setDbName(cached.dbName);
        }
        // No cached key → wait for the WebAuthn PRF ceremony via DeviceAuthGate/signIn
      }
    }
  }, [user]); // intentional: other referenced values are stable refs or setters

  if (encryptionKey == null || dbName == null) {
    return (
      <MxdbReadyContext.Provider value={mxdbReadyContext}>
        {children}
      </MxdbReadyContext.Provider>
    );
  }

  return (
    <MxdbReadyContext.Provider value={mxdbReadyContext}>
      <DbsProvider name={dbName} encryptionKey={encryptionKey} collections={collections} logger={logger} onError={onError}>
        <ClientToServerSyncProvider collections={collections} onError={onError} onUnauthorized={signOut} onSyncRejected={onSyncRejected} onSyncAmended={onSyncAmended}>
          <RemoteAssistanceContext.Provider value={remoteAssistance}>
            <ClientToServerProvider />
            <ServerToClientProvider />
            {children}
          </RemoteAssistanceContext.Provider>
        </ClientToServerSyncProvider>
      </DbsProvider>
    </MxdbReadyContext.Provider>
  );
});
