/**
 * Asigna responsable de firma a los pendientes heredados (`approver_id` NULL).
 *
 * Los pendientes creados antes de las oficinas no tienen `approver_id` y no
 * se pueden aprobar: solo un administrador los ve para reasignarlos. Este
 * script los rellena de forma idempotente:
 *
 * - sin `--to`, elige el primer firmante vigente de la oficina del remitente
 *   (o un respaldo global), igual que la vista previa del envío;
 * - con `--to <correo>`, usa ese administrador activo si puede firmar para
 *   cada remitente (firmante de su oficina o respaldo; nunca autofirma).
 *
 * Simula por defecto. Con `--apply` guarda una copia de los mensajes en
 * `data/backups/`, actualiza en transacción y registra el cambio en
 * `message_approver_events`. Los que no tienen candidato se dejan como están
 * para reasignarlos a mano desde la bandeja.
 *
 * Uso: npx tsx scripts/backfill-approvers.ts [--to correo@dominio] [--apply]
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { and, asc, eq, isNull, sql } from 'drizzle-orm';

import { db, sql as sqlClient } from '../src/db/index.js';
import {
  documentMessages,
  documents,
  messageApproverEvents,
  offices,
  users,
} from '../src/db/schema.js';
import type { ApproverOption } from '@sirpefoffice/shared';
import {
  defaultApproverForSender,
  resolveApprover,
} from '../src/lib/approvers.js';

interface Assignment {
  messageId: string;
  subject: string;
  senderId: string;
  senderName: string;
  senderOfficeId: string | null;
  senderOfficeName: string | null;
  currentOfficeId: string | null;
  currentOfficeName: string | null;
  approver: ApproverOption;
  action: 'auto_reassigned' | 'reassigned';
}

interface Unresolved {
  messageId: string;
  subject: string;
  senderName: string;
  reason: string;
}

function parseArgs(): { apply: boolean; toEmail: string | null } {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const toIndex = args.indexOf('--to');
  if (toIndex === -1) return { apply, toEmail: null };

  const value = args[toIndex + 1]?.trim().toLowerCase();
  if (!value || value.startsWith('--')) {
    console.error('Uso: npx tsx scripts/backfill-approvers.ts [--to correo@dominio] [--apply]');
    process.exit(1);
  }
  return { apply, toEmail: value };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function main(): Promise<void> {
  const { apply, toEmail } = parseArgs();

  let explicitTarget: { id: string; email: string; name: string } | null = null;
  if (toEmail) {
    const [target] = await db
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .where(
        and(
          sql`lower(${users.email}) = ${toEmail}`,
          eq(users.role, 'admin'),
          eq(users.isActive, true),
        ),
      )
      .limit(1);

    if (!target) {
      console.error(`✖ No existe un administrador activo con el correo ${toEmail}`);
      process.exit(1);
    }
    explicitTarget = target;
  }

  const pending = await db
    .select({
      id: documentMessages.id,
      subject: documentMessages.subject,
      senderId: documentMessages.senderId,
      senderName: users.name,
      senderOfficeId: documentMessages.senderOfficeId,
      senderOfficeName: documentMessages.senderOfficeName,
      currentOfficeId: users.officeId,
      currentOfficeName: offices.name,
    })
    .from(documentMessages)
    .innerJoin(users, eq(users.id, documentMessages.senderId))
    .leftJoin(offices, eq(offices.id, users.officeId))
    .where(
      and(
        eq(documentMessages.status, 'pending_approval'),
        isNull(documentMessages.approverId),
      ),
    )
    .orderBy(asc(documentMessages.createdAt));

  const assignments: Assignment[] = [];
  const unresolved: Unresolved[] = [];

  for (const row of pending) {
    let approver: ApproverOption | null = null;
    try {
      approver = explicitTarget
        ? await resolveApprover({ sub: row.senderId }, explicitTarget.id)
        : await defaultApproverForSender({ sub: row.senderId });
    } catch (error) {
      unresolved.push({
        messageId: row.id,
        subject: row.subject,
        senderName: row.senderName,
        reason: errorMessage(error),
      });
      continue;
    }

    if (!approver) {
      unresolved.push({
        messageId: row.id,
        subject: row.subject,
        senderName: row.senderName,
        reason: 'No hay firmante vigente para la oficina del remitente ni respaldo global',
      });
      continue;
    }

    assignments.push({
      messageId: row.id,
      subject: row.subject,
      senderId: row.senderId,
      senderName: row.senderName,
      senderOfficeId: row.senderOfficeId,
      senderOfficeName: row.senderOfficeName,
      currentOfficeId: row.currentOfficeId,
      currentOfficeName: row.currentOfficeName,
      approver,
      action: explicitTarget ? 'reassigned' : 'auto_reassigned',
    });
  }

  console.log(
    `${apply ? 'Aplicando' : 'Simulación'} de backfill de responsables de firma` +
      (explicitTarget ? ` → ${explicitTarget.name} <${explicitTarget.email}>` : ''),
  );
  console.log('');

  if (assignments.length === 0 && unresolved.length === 0) {
    console.log('✔ No hay pendientes heredados sin responsable. Nada que hacer.');
    return;
  }

  for (const item of assignments) {
    const officeLabel = item.approver.officeName
      ? ` · ${item.approver.kind === 'backup' ? 'respaldo' : `oficina ${item.approver.officeName}`}`
      : '';
    console.log(
      `  → ${item.messageId} · «${item.subject}» · ${item.senderName} ⇒ ` +
        `${item.approver.name}${officeLabel}`,
    );
  }
  for (const item of unresolved) {
    console.log(
      `  ! ${item.messageId} · «${item.subject}» · ${item.senderName} ⇒ SIN ASIGNAR (${item.reason})`,
    );
  }

  console.log('');
  console.log(
    `Pendientes: ${pending.length} · asignables: ${assignments.length} · sin candidato: ${unresolved.length}`,
  );

  if (!apply) {
    console.log('\nSimulación: vuelve a ejecutar con --apply para aplicar los cambios.');
    return;
  }
  if (assignments.length === 0) return;

  const backupDir = resolve(process.cwd(), 'data/backups');
  await mkdir(backupDir, { recursive: true });
  const backupPath = resolve(
    backupDir,
    `backfill-approvers-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  const snapshot = await db
    .select()
    .from(documentMessages)
    .where(isNull(documentMessages.approverId));
  await writeFile(
    backupPath,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        messageIds: assignments.map((item) => item.messageId),
        documentMessages: snapshot,
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`Copia de seguridad: ${backupPath}`);

  const now = new Date();
  let applied = 0;
  await db.transaction(async (tx) => {
    for (const item of assignments) {
      const senderOfficeId = item.senderOfficeId ?? item.currentOfficeId ?? null;
      const senderOfficeName =
        item.senderOfficeName ?? item.currentOfficeName ?? null;

      const updated = await tx
        .update(documentMessages)
        .set({
          approverId: item.approver.id,
          assignedAt: now,
          assignmentSource: 'backfill',
          senderOfficeId,
          senderOfficeName,
          updatedAt: now,
        })
        .where(
          and(
            eq(documentMessages.id, item.messageId),
            eq(documentMessages.status, 'pending_approval'),
            isNull(documentMessages.approverId),
          ),
        )
        .returning({ id: documentMessages.id });

      if (updated.length === 0) continue;

      await tx.insert(messageApproverEvents).values({
        messageId: item.messageId,
        fromUserId: null,
        toUserId: item.approver.id,
        actorId: explicitTarget?.id ?? null,
        action: item.action,
        reason: explicitTarget
          ? `Backfill de pendientes heredados con --to ${explicitTarget.email}`
          : 'Backfill de pendientes heredados',
      });
      applied += 1;
    }
  });

  console.log(`✔ ${applied} pendiente(s) reasignado(s).`);
}

main()
  .catch((error) => {
    console.error('Error en el backfill de responsables:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sqlClient.end({ timeout: 5 }).catch(() => undefined);
  });
