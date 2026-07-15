/**
 * CDS Hooks service — Epic Agent Factory integration point.
 *
 * Epic's Agent Factory (and Hyperspace directly) call these endpoints at key
 * Radiant workflow moments. ValueRad responds with Cards that appear inline in
 * the clinician's workspace without requiring a context switch.
 *
 * Spec: https://cds-hooks.org/specification/current/
 *
 * Registered hooks:
 *   patient-view   — fires when a patient chart opens in Radiant
 *   order-select   — fires when a clinician selects/opens an imaging order
 *   order-sign     — fires when an imaging order is about to be signed
 *
 * Each hook runs the ValueRad agent in "recommend" mode and translates the
 * agent's proposals into CDS Cards + Suggestions.
 */

import { Router } from 'express';
import { runAgent, createClient } from '../agent/runner.js';
import { store } from '../lib/store.js';
import { queue } from '../lib/jobs.js';
import { FhirClient, SchedulingClient } from '../lib/fhir.js';
import { loadActiveRulePack } from '../lib/features.js';
import { supplies } from '../lib/supplies.js';

const router = Router();

// ---------------------------------------------------------------------------
// Discovery endpoint — Epic queries this at activation time to learn which
// hooks ValueRad provides and what FHIR data to prefetch with each call.
// ---------------------------------------------------------------------------
router.get('/services', (_req, res) => {
  res.json({
    services: [
      {
        hook: 'patient-view',
        id: 'valuerad-patient-view',
        title: 'ValueRad — Patient Overview',
        description:
          'Surfaces scheduling risk, no-show probability, open prior-auth issues, ' +
          'and backfill opportunities when a patient chart opens in Radiant.',
        prefetch: {
          patient:          'Patient/{{context.patientId}}',
          appointments:     'Appointment?patient={{context.patientId}}&_sort=date&_count=5',
          serviceRequests:  'ServiceRequest?patient={{context.patientId}}&status=active&_sort=-authored&_count=10',
          coverage:         'Coverage?patient={{context.patientId}}&status=active',
        },
      },
      {
        hook: 'order-select',
        id: 'valuerad-order-select',
        title: 'ValueRad — Order Intelligence',
        description:
          'Checks prior-auth requirement, insurance eligibility, and suggests ' +
          'optimal scheduling slots the moment a clinician opens an imaging order.',
        prefetch: {
          patient:  'Patient/{{context.patientId}}',
          coverage: 'Coverage?patient={{context.patientId}}&status=active',
        },
      },
      {
        hook: 'order-sign',
        id: 'valuerad-order-sign',
        title: 'ValueRad — Pre-Sign Auth Guard',
        description:
          'Performs a final prior-auth and eligibility gate before an imaging ' +
          'order is signed. Blocks orders that will fail payer review.',
        prefetch: {
          patient:  'Patient/{{context.patientId}}',
          coverage: 'Coverage?patient={{context.patientId}}&status=active',
        },
      },
    ],
  });
});

// ---------------------------------------------------------------------------
// Shared: build agent services from a CDS Hooks call (prefetch + FHIR token)
// ---------------------------------------------------------------------------
async function buildServices({ prefetch, fhirAuthorization, fhirServer }) {
  let fhir = null;
  let scheduling = null;

  // Epic may supply an access token so the hook service can query FHIR directly
  // for data not in prefetch (SMART on CDS Hooks, draft spec).
  if (fhirAuthorization?.access_token && fhirServer) {
    fhir = new FhirClient({
      baseUrl: fhirServer,
      accessToken: fhirAuthorization.access_token,
    });
    scheduling = new SchedulingClient(fhir);
  }

  const rulePack = await loadActiveRulePack();

  return {
    store,
    queue,
    supplies,
    fhir,
    scheduling: scheduling ?? {
      findOpenSlots: async () => [],
      bookAppointment: async (a) => a,
    },
    // Inject prefetched resources so tools can read them without a live FHIR call
    patient:      prefetch?.patient ?? null,
    coverage:     prefetch?.coverage?.entry?.[0]?.resource ?? null,
    appointments: (prefetch?.appointments?.entry ?? []).map((e) => e.resource),
    orders:       (prefetch?.serviceRequests?.entry ?? []).map((e) => e.resource),
    rulePack,
  };
}

// ---------------------------------------------------------------------------
// Shared: run agent → translate output → CDS Cards
// ---------------------------------------------------------------------------
async function runHook({ task, services, patientId, encounterId }) {
  const client = await createClient();
  // No API key in dev — return an informational card rather than erroring.
  if (!client) {
    return [{
      summary: 'ValueRad agent unavailable (no API key)',
      indicator: 'info',
      source: { label: 'ValueRad', url: 'https://valuerad.com' },
    }];
  }

  let agentResult;
  try {
    agentResult = await runAgent({
      task,
      client,
      services,
      ctx: { patientId, encounterId },
      mode: 'recommend',
    });
  } catch (err) {
    console.error('[cds-hooks] agent error:', err.message);
    return [{
      summary: 'ValueRad agent encountered an error.',
      detail: err.message,
      indicator: 'warning',
      source: { label: 'ValueRad' },
    }];
  }

  return buildCards(agentResult);
}

// ---------------------------------------------------------------------------
// Translate agent output text + tool records into CDS Cards.
// The agent surfaces proposals; we map them to card indicators.
// ---------------------------------------------------------------------------
function buildCards(agentResult) {
  const cards = [];
  const text = agentResult?.finalText ?? agentResult?.text ?? '';

  // One summary card from the agent's narrative
  if (text) {
    cards.push({
      summary: 'ValueRad Recommendation',
      detail: text,
      indicator: 'info',
      source: { label: 'ValueRad', url: 'https://valuerad.com' },
    });
  }

  // Inspect tool records for actionable proposals
  for (const record of agentResult?.toolRecords ?? []) {
    if (record.outcome === 'proposed') {
      const card = proposalToCard(record);
      if (card) cards.push(card);
    }
    if (record.outcome === 'executed') {
      const card = executedToCard(record);
      if (card) cards.push(card);
    }
    if (record.outcome === 'blocked') {
      cards.push({
        summary: `Action blocked: ${record.tool}`,
        detail: record.reason,
        indicator: 'warning',
        source: { label: 'ValueRad' },
      });
    }
  }

  return cards.length ? cards : [{
    summary: 'ValueRad: no recommendations at this time.',
    indicator: 'info',
    source: { label: 'ValueRad' },
  }];
}

function proposalToCard(record) {
  switch (record.tool) {
    case 'book_appointment':
      return {
        summary: 'ValueRad: Ready to book appointment',
        detail: `Proposed booking for patient ${record.input?.patientId} in slot ${record.input?.slotId}.`,
        indicator: 'info',
        source: { label: 'ValueRad' },
        suggestions: [{
          label: 'Approve & Book',
          actions: [{
            type: 'create',
            description: 'Book the proposed appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'booked',
              start: record.input?.start,
              end: record.input?.end,
              participant: [{ actor: { reference: `Patient/${record.input?.patientId}` }, status: 'accepted' }],
            },
          }],
        }],
      };
    case 'submit_prior_auth':
      return {
        summary: 'ValueRad: Prior auth required',
        detail: `Prior authorization needed for ${record.input?.modality} (payer: ${record.input?.payer}).`,
        indicator: 'warning',
        source: { label: 'ValueRad' },
      };
    default:
      return null;
  }
}

function executedToCard(record) {
  if (record.tool === 'check_eligibility') return null; // surfaced in narrative
  if (record.tool === 'assess_no_show_risk') {
    const risk = record.result?.score ?? 0;
    return risk >= 0.6 ? {
      summary: `ValueRad: High no-show risk (${Math.round(risk * 100)}%)`,
      detail: record.result?.breakdown ?? '',
      indicator: 'warning',
      source: { label: 'ValueRad' },
    } : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Hook: patient-view
// ---------------------------------------------------------------------------
router.post('/services/valuerad-patient-view', async (req, res) => {
  const { context = {}, prefetch = {}, fhirAuthorization, fhirServer } = req.body ?? {};
  const { patientId, encounterId } = context;

  const services = await buildServices({ prefetch, fhirAuthorization, fhirServer });

  const task =
    `A clinician just opened patient ${patientId}'s chart in Radiant. ` +
    `Review their upcoming appointments, active imaging orders, and insurance coverage. ` +
    `Identify: (1) any prior auth issues, (2) no-show risk for upcoming studies, ` +
    `(3) backfill opportunities. Summarise in 3 bullet points.`;

  const cards = await runHook({ task, services, patientId, encounterId });
  res.json({ cards });
});

// ---------------------------------------------------------------------------
// Hook: order-select
// ---------------------------------------------------------------------------
router.post('/services/valuerad-order-select', async (req, res) => {
  const { context = {}, prefetch = {}, fhirAuthorization, fhirServer } = req.body ?? {};
  const { patientId, encounterId, draftOrders } = context;

  // Extract modality from the first draft order if available
  const firstOrder = draftOrders?.entry?.[0]?.resource;
  const modality = firstOrder?.code?.coding?.[0]?.code ?? 'imaging study';

  const services = await buildServices({ prefetch, fhirAuthorization, fhirServer });

  const task =
    `A clinician just selected a ${modality} order for patient ${patientId}. ` +
    `Check: (1) eligibility/coverage for this modality, (2) prior auth requirement, ` +
    `(3) find the best available scanner slot. ` +
    `If auth is required and not yet obtained, flag it. If eligible, recommend the top slot.`;

  const cards = await runHook({ task, services, patientId, encounterId });
  res.json({ cards });
});

// ---------------------------------------------------------------------------
// Hook: order-sign
// ---------------------------------------------------------------------------
router.post('/services/valuerad-order-sign', async (req, res) => {
  const { context = {}, prefetch = {}, fhirAuthorization, fhirServer } = req.body ?? {};
  const { patientId, encounterId, draftOrders } = context;

  const firstOrder = draftOrders?.entry?.[0]?.resource;
  const modality = firstOrder?.code?.coding?.[0]?.code ?? 'imaging study';
  const orderId   = firstOrder?.id ?? 'unknown';

  const services = await buildServices({ prefetch, fhirAuthorization, fhirServer });

  const task =
    `A clinician is about to SIGN a ${modality} order (id: ${orderId}) for patient ${patientId}. ` +
    `Perform a final gate: check prior auth status and insurance eligibility. ` +
    `If auth is missing or coverage is inactive, return a WARNING card with the reason. ` +
    `If all clear, confirm it is safe to sign.`;

  const cards = await runHook({ task, services, patientId, encounterId });
  res.json({ cards });
});

export { router as cdsHooksRouter };
