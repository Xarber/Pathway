// SPDX-License-Identifier: AGPL-3.0-only
import React, { useState } from 'react';
import { View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { AccountOverview } from '@authnjs/expo/account-overview';
import type { Transport } from '../../../../packages/shared/src/index';
import { useSession } from '../lib/session';
import { Button, Card, Label, SectionTitle } from './ui';

type Appearance = 'light' | 'dark' | 'system';
type Preferences = { appearance: Appearance; transport: Transport };
type Record = { data: Preferences; revision: number };
type Overview = {
  name?: string;
  givenName?: string;
  familyName?: string;
  username?: string;
  picture?: string;
  clientId?: string;
};

export default function PathwayAccountOverview({
  appearance,
  mode,
  onApply,
}: {
  appearance: string;
  mode: Transport;
  onApply: (data: Preferences) => Promise<void>;
}) {
  const { api, base, session, logout } = useSession();
  const profile = useQuery({
    queryKey: ['account-overview', base, session?.profile.id],
    queryFn: () => api.request<Overview>('/account/overview'),
    enabled: !!session,
    retry: false,
    staleTime: 60000,
  });
  const remote = profile.data;
  if (!session) return null;
  return (
    <AccountOverview
      profile={{
        name:
          [remote?.givenName, remote?.familyName].filter(Boolean).join(' ') ||
          remote?.name ||
          session.profile.name,
        username: remote?.username || session.profile.username,
        photo: remote?.picture ? { uri: remote.picture } : undefined,
      }}
      clientId={remote?.clientId}
      onSignOut={logout}
      settings={
        <SyncSettings
          key={session.profile.id}
          current={{
            appearance: appearance === 'dark' || appearance === 'light' ? appearance : 'system',
            transport: mode,
          }}
          onApply={onApply}
        />
      }
    />
  );
}

function SyncSettings({
  current,
  onApply,
}: {
  current: Preferences;
  onApply: (data: Preferences) => Promise<void>;
}) {
  const { api } = useSession();
  const [record, setRecord] = useState<Record | null | undefined>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setStatus('');
    try {
      await operation();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not sync preferences.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <SectionTitle icon="cloud-outline">Sync settings</SectionTitle>
      <Label muted>Store appearance and default transport privately in X-Center ID.</Label>
      <View style={{ gap: 8 }}>
        <Button
          title="Check cloud settings"
          secondary
          disabled={busy}
          onPress={() =>
            void run(async () => {
              const result = await api.request<{ record: Record | null }>('/account/preferences');
              setRecord(result.record);
              setStatus(result.record ? 'Cloud settings loaded.' : 'No cloud settings saved.');
            })
          }
        />
        {record && (
          <Label muted>
            Cloud settings · {record.data.appearance} · {record.data.transport}
          </Label>
        )}
        {record && (
          <Button
            title="Use cloud settings on this device"
            disabled={busy}
            onPress={() =>
              void run(async () => {
                await onApply(record.data);
                setStatus('Cloud settings applied.');
              })
            }
          />
        )}
        {record !== undefined && (
          <Button
            title="Save this device’s settings"
            disabled={busy}
            onPress={() =>
              void run(async () => {
                const result = await api.request<{ record: Record }>(
                  '/account/preferences',
                  'PATCH',
                  {
                    data: current,
                    revision: record?.revision ?? 0,
                  },
                );
                setRecord(result.record);
                setStatus('Settings saved privately to X-Center ID.');
              })
            }
          />
        )}
        {record && (
          <Button
            title="Remove cloud settings"
            secondary
            disabled={busy}
            onPress={() =>
              void run(async () => {
                await api.request('/account/preferences', 'DELETE', { revision: record.revision });
                setRecord(null);
                setStatus('Cloud settings removed. This device’s settings are still available.');
              })
            }
          />
        )}
        {!!status && <Label>{status}</Label>}
      </View>
    </Card>
  );
}
