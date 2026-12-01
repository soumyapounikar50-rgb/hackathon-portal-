import { NextRequest, NextResponse } from 'next/server';
import { getAllRegistrations, updateRegistrationStatus, deleteRegistration, saveRegistration, getKVConfig } from '@/lib/storage';
import { convertRegistrationsToCSV, convertParticipantContactsToCSV } from '@/lib/utils';
import { timingSafeCompare, checkRateLimit, recordRateLimitAttempt, resetRateLimit } from '@/lib/security';

export const dynamic = 'force-dynamic';

const ADMIN_PASSKEY = process.env.ADMIN_SECRET || 'Synapse#Fest2026';

function getClientIp(req: NextRequest): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.headers.get('x-real-ip') || '127.0.0.1';
}

function verifyAuthorization(req: NextRequest, ip: string): { authorized: boolean; error?: string; status?: number } {
  // Check if IP is currently locked out by brute-force detector
  const rate = checkRateLimit(ip, 'admin_auth', 5, 10 * 60 * 1000, 15 * 60 * 1000);
  if (!rate.allowed) {
    return {
      authorized: false,
      error: `Too many failed attempts. Security lockout active. Please try again in ${rate.retryAfterSec} seconds.`,
      status: 429
    };
  }

  // Extract provided key from Authorization header or ?key= param
  let candidateKey = '';
  const authHeader = req.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    candidateKey = authHeader.slice(7).trim();
  } else {
    const { searchParams } = new URL(req.url);
    candidateKey = searchParams.get('key')?.trim() || '';
  }

  if (!candidateKey) {
    return { authorized: false, error: 'Unauthorized: Passkey required', status: 401 };
  }

  // Constant-time comparison (Prevents timing attacks)
  const isValid = timingSafeCompare(candidateKey, ADMIN_PASSKEY);

  if (!isValid) {
    recordRateLimitAttempt(ip, 'admin_auth');
    return {
      authorized: false,
      error: `Unauthorized: Invalid Admin Secret. (${rate.remaining - 1} attempts remaining before lockout)`,
      status: 401
    };
  }

  // Reset rate limit on successful authorization
  resetRateLimit(ip, 'admin_auth');
  return { authorized: true };
}

export async function GET(req: NextRequest) {
  const clientIp = getClientIp(req);
  const auth = verifyAuthorization(req, clientIp);

  if (!auth.authorized) {
    return NextResponse.json({ error: auth.error }, { status: auth.status || 401 });
  }

  const { searchParams } = new URL(req.url);
  const format = searchParams.get('format');
  const compFilter = searchParams.get('competition');
  
  let registrations = await getAllRegistrations();

  if (compFilter && compFilter !== 'all') {
    registrations = registrations.filter(r => r.competitionId === compFilter);
  }

  const csvExporters: Record<string, { suffix: string; generate: () => string }> = {
    csv: { suffix: '', generate: () => convertRegistrationsToCSV(registrations) },
    emails_csv: { suffix: '-emails', generate: () => convertParticipantContactsToCSV(registrations, 'email') },
    phones_csv: { suffix: '-phones', generate: () => convertParticipantContactsToCSV(registrations, 'phone') }
  };

  if (format && csvExporters[format]) {
    const compSlug = compFilter && compFilter !== 'all' ? compFilter : 'all-competitions';
    const { suffix, generate } = csvExporters[format];
    const csvContent = generate();
    return new NextResponse(csvContent, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="el-nino-${compSlug}${suffix}-${new Date().toISOString().slice(0, 10)}.csv"`
      }
    });
  }

  // 1-Click WhatsApp Contacts Import (.VCF File)
  if (format === 'vcf') {
    let vcfContent = '';
    const seenPhones = new Set<string>();

    for (const reg of registrations) {
      // Leader Contact
      const leaderPhone = reg.leader?.phone?.trim();
      if (leaderPhone && !seenPhones.has(leaderPhone)) {
        seenPhones.add(leaderPhone);
        const cleanPhone = leaderPhone.replace(/[^0-9+]/g, '');
        vcfContent += `BEGIN:VCARD\nVERSION:3.0\nFN:ElNino - ${reg.leader.name} (${reg.competitionName})\nTEL;TYPE=CELL,VOICE:${cleanPhone}\nNOTE:Team: ${reg.teamName} | ${reg.leader.college}\nEND:VCARD\n`;
      }

      // Member Contacts
      if (Array.isArray(reg.members)) {
        for (const m of reg.members) {
          const mPhone = m?.phone?.trim();
          if (mPhone && !seenPhones.has(mPhone)) {
            seenPhones.add(mPhone);
            const cleanPhone = mPhone.replace(/[^0-9+]/g, '');
            vcfContent += `BEGIN:VCARD\nVERSION:3.0\nFN:ElNino - ${m.name} (${reg.competitionName})\nTEL;TYPE=CELL,VOICE:${cleanPhone}\nNOTE:Team: ${reg.teamName} | ${m.college || reg.leader.college}\nEND:VCARD\n`;
          }
        }
      }
    }

    return new NextResponse(vcfContent, {
      status: 200,
      headers: {
        'Content-Type': 'text/vcard; charset=utf-8',
        'Content-Disposition': `attachment; filename="el-nino-whatsapp-contacts.vcf"`
      }
    });
  }

  const totalFeeCollected = registrations.reduce((acc, r) => acc + (r.fee || 0), 0);
  const totalStudents = registrations.reduce((acc, r) => acc + 1 + (r.members ? r.members.length : 0), 0);

  return NextResponse.json({
    registrations,
    metrics: {
      totalRegistrations: registrations.length,
      totalStudents,
      totalFeeCollected,
      isCloudStorageConnected: Boolean(getKVConfig()),
      byCompetition: {
        hackathon: registrations.filter(r => r.competitionId === 'hackathon').length,
        ideathon: registrations.filter(r => r.competitionId === 'ideathon').length,
        'reel-making': registrations.filter(r => r.competitionId === 'reel-making').length
      }
    }
  });
}

export async function POST(req: NextRequest) {
  const clientIp = getClientIp(req);
  const auth = verifyAuthorization(req, clientIp);

  if (!auth.authorized) {
    return NextResponse.json({ error: auth.error }, { status: auth.status || 401 });
  }

  try {
    const body = await req.json();
    if (body.action === 'sync' && Array.isArray(body.registrations)) {
      for (const reg of body.registrations) {
        if (reg && reg.id && reg.teamName) {
          await saveRegistration(reg);
        }
      }
      const all = await getAllRegistrations();
      return NextResponse.json({
        success: true,
        message: 'Registrations synchronized successfully',
        count: all.length,
        registrations: all
      });
    }

    return NextResponse.json({ error: 'Invalid action payload' }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: 'Sync failed: ' + err.message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const clientIp = getClientIp(req);
  const auth = verifyAuthorization(req, clientIp);

  if (!auth.authorized) {
    return NextResponse.json({ error: auth.error }, { status: auth.status || 401 });
  }

  try {
    const body = await req.json();
    const { id, status } = body;

    if (!id || !['confirmed', 'pending_verification', 'rejected'].includes(status)) {
      return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
    }

    const success = await updateRegistrationStatus(id, status);
    if (!success) {
      return NextResponse.json({ error: 'Registration not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, message: 'Status updated securely' });
  } catch (error: any) {
    return NextResponse.json({ error: 'Failed to update record' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const clientIp = getClientIp(req);
  const auth = verifyAuthorization(req, clientIp);

  if (!auth.authorized) {
    return NextResponse.json({ error: auth.error }, { status: auth.status || 401 });
  }

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Registration ID is required' }, { status: 400 });
    }

    const success = await deleteRegistration(id);
    if (!success) {
      return NextResponse.json({ error: 'Registration not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, message: 'Registration deleted successfully' });
  } catch (error: any) {
    return NextResponse.json({ error: 'Failed to delete record' }, { status: 500 });
  }
}
