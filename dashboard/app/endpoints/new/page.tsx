import type { Metadata } from 'next';
import { PageLink } from '@/components/PageLink';
import { createEndpoint } from '@/app/actions';
import { EndpointForm } from '@/components/EndpointForm';
import { EMPTY_FIELDS } from '@/lib/endpoint-form';
import { requireSession } from '@/lib/session';

export const metadata: Metadata = { title: 'New endpoint · Hookrelay' };

export const dynamic = 'force-dynamic';

export default async function NewEndpointPage() {
  // This page shows no data, so nothing else would check the session here. But
  // someone whose session ran out should learn that before filling the form in.
  await requireSession();
  return (
    <>
      <p className="crumbs">
        <PageLink href="/endpoints">Endpoints</PageLink> / New
      </p>
      <div className="page-header">
        <h1>New endpoint</h1>
      </div>
      <div className="panel form-panel">
        <EndpointForm
          action={createEndpoint}
          initial={EMPTY_FIELDS}
          cancelHref="/endpoints"
        />
      </div>
    </>
  );
}
