// Adding a runner on Coolify (2.6): the compose to paste in Coolify, what to do there, then its address and the pairing
// code its terminal gives. Updated later through the API of Coolify, from the card of the runner (Agentico).
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Code, Form, LoadingButton, String as TextInput } from '@llmnative/react';
import { coolifyCompose } from '../setup/coolify';
import { RUNNER_VERSION } from '../setup/steps';
import type { RunnerUiTexts } from './texts';

export function CoolifyInstall({ t, footer, onConnect, version = RUNNER_VERSION }: {
    t: RunnerUiTexts;
    footer: HTMLElement | null;
    onConnect: (url: string, code: string) => Promise<void>;
    version?: string;
}) {
    const [url, setUrl] = useState('');
    const [code, setCode] = useState('');
    const address = (/^https?:\/\//.test(url.trim()) ? url.trim() : `https://${url.trim()}`).replace(/\/+$/, '');
    return (
        <div className="flex flex-col gap-3">
            <ol className="list-decimal space-y-1 pl-5 text-sm">
                <li>{t.coolifyStepResource}</li>
                <li>{t.coolifyStepDomain}</li>
                <li>{t.coolifyStepDeploy}</li>
                <li>{t.coolifyStepPair} <code className="rounded bg-muted px-1">node src/cli.ts pair</code></li>
                <li>{t.coolifyStepConnect}</li>
            </ol>
            <Code language="yaml" showCopy>{coolifyCompose(version)}</Code>
            <Form appearance="empty" showNotice={false} onSubmit={() => false} defaultValues={{ url, code }}>
                <TextInput name="url" label={t.addUrl} placeholder="https://runner.example.com" onChange={({ value }) => setUrl(String(value ?? ''))} />
                <TextInput name="code" label={t.addCode} placeholder="ABCD-EFGH" autoComplete="off" onChange={({ value }) => setCode(String(value ?? ''))} />
            </Form>
            <p className="text-xs text-muted-foreground">{t.coolifyUpdatesHint}</p>
            {footer && createPortal(
                <LoadingButton label={t.addConnect} variant="primary" disabled={!url.trim() || code.trim().length < 8} onClick={() => onConnect(address, code.trim())} />,
                footer,
            )}
        </div>
    );
}
