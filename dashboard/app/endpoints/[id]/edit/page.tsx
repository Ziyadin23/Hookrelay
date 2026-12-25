import type { Metadata } from 'next';
import { PageLink } from '@/components/PageLink';
import { deleteEndpoint, updateEndpoint } from '@/app/actions';
import { DeleteEndpoint } from '@/components/DeleteEndpoint';
import { EndpointForm } from '@/components/EndpointForm';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { fieldsOf } from '@/lib/endpoint-form';
import { destination } from '@/lib/format';
import { orNotFound } from '@/lib/load';

export const metadata: Metadata = { title: 'Edit endpoint · Hookrelay' };

export const dynamic = 'force-dynamic';

export default withApiProblem(async function EditEndpointPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const endpoint = await orNotFound(api.getEndpoint(id));

  return (
    <>
      <p className="crumbs">
        <PageLink href="/endpoints">Endpoints</PageLink> /{' '}
        <PageLink href={`/endpoints/${id}`} className="mono">
          {endpoint.id}
        </PageLink>{' '}
        / Edit
      </p>
      <div className="page-header">
        <div>
          <h1>Edit endpoint</h1>
          <p className="muted break">
            {endpoint.type === 'TELEGRAM' ? 'Telegram' : 'HTTP'} ·{' '}
            {destination(endpoint)}
          </p>
        </div>
      </div>
      <div className="panel form-panel">
        <EndpointForm
          action={updateEndpoint.bind(null, endpoint.id)}
          initial={fieldsOf(endpoint)}
          type={endpoint.type}
          cancelHref={`/endpoints/${id}`}
        />
      </div>
      <div className="form-panel">
        <DeleteEndpoint action={deleteEndpoint.bind(null, endpoint.id)} />
      </div>
    </>
  );
});
