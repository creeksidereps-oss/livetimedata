'use server';

import { sql } from '@vercel/postgres';
import { revalidatePath } from 'next/cache';
import { publishEvent, type IntakeResult } from '@/lib/events/intake/publishEvent';
import { parseFranchiseLocationsInput } from '@/lib/events/franchise/parseLocations';
import { verifyFranchiseLocations } from '@/lib/events/franchise/verifyLocations';
import { enqueueFranchiseFanout, processFranchiseFanoutBatch, type FranchiseEventPayload } from '@/lib/events/franchise/fanout';

// Mock Amazon SES Wrapper
async function sendSesNotification(email: string, title: string) {
  console.log(`[SES MOCK] Email sent to ${email} for event "${title}" - "Your Content is Live!"`);
  // TODO: Implement actual AWS SES sendEmail call using aws-sdk or nodemailer
}

export async function acceptAction(id: string, type: string, email: string, title: string) {
  try {
    if (type === 'event') {
      await sql`UPDATE events SET status = 'approved', updated_at = NOW() WHERE id = ${id}`;
    } else if (type === 'webcam') {
      await sql`UPDATE webcams SET status = 'live', updated_at = NOW() WHERE id = ${id}`;
    } else if (type === 'photo') {
      await sql`UPDATE photos SET status = 'approved', updated_at = NOW() WHERE id = ${id}`;
    }
    
    if (email) {
      await sendSesNotification(email, title);
    }
    
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error) {
    console.error('Accept Action Failed:', error);
    return { success: false, error: 'Database error' };
  }
}

export async function needsAttentionAction(id: string, type: string) {
  try {
    if (type === 'event') {
      await sql`UPDATE events SET status = 'needs_attention', updated_at = NOW() WHERE id = ${id}`;
    } else if (type === 'webcam') {
      await sql`UPDATE webcams SET status = 'needs_attention', updated_at = NOW() WHERE id = ${id}`;
    } else if (type === 'photo') {
      await sql`UPDATE photos SET status = 'needs_attention', updated_at = NOW() WHERE id = ${id}`;
    }
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error) {
    console.error('Needs Attention Action Failed:', error);
    return { success: false, error: 'Database error' };
  }
}

export async function stealthLegalHoldAction(id: string, type: string, submittingEmail: string, rawContent: string) {
  try {
    // Atomic Transaction for Stealth Legal Hold
    await sql`BEGIN`;
    
    await sql`
      INSERT INTO legal_quarantine (original_item_id, item_type, submitting_user_email, submission_timestamp, raw_submission_content)
      VALUES (${id}, ${type}, ${submittingEmail}, NOW(), ${rawContent}::jsonb)
    `;

    if (type === 'event') {
      await sql`UPDATE events SET status = 'legal_hold', updated_at = NOW() WHERE id = ${id}`;
    } else if (type === 'webcam') {
      await sql`UPDATE webcams SET status = 'legal_hold', updated_at = NOW() WHERE id = ${id}`;
    } else if (type === 'photo') {
      await sql`UPDATE photos SET status = 'legal_hold', updated_at = NOW() WHERE id = ${id}`;
    }
    
    await sql`COMMIT`;
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error) {
    await sql`ROLLBACK`;
    console.error('Stealth Legal Hold Action Failed:', error);
    return { success: false, error: 'Database transaction error' };
  }
}

export async function hardTrashAction(id: string, type: string) {
  try {
    if (type === 'event') {
      await sql`DELETE FROM events WHERE id = ${id}`;
    } else if (type === 'webcam') {
      await sql`DELETE FROM webcams WHERE id = ${id}`;
    } else if (type === 'photo') {
      await sql`DELETE FROM photos WHERE id = ${id}`;
    }
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error) {
    console.error('Hard Trash Action Failed:', error);
    return { success: false, error: 'Database error' };
  }
}

export async function editItemAction(id: string, type: string, updates: any) {
  try {
    if (type === 'event') {
      // Very basic raw SQL UPDATE construction for known editable fields
      await sql`
        UPDATE events 
        SET 
          title = ${updates.title}, 
          category = ${updates.category}, 
          venue = ${updates.venue}, 
          details = ${updates.details},
          city_name = ${updates.city_name},
          state_name = ${updates.state_name},
          start_time = ${updates.start_time},
          event_date = ${updates.event_date}::timestamp,
          social_urls = ${updates.social_urls},
          official_info_url = ${updates.official_info_url},
          affiliate_url = ${updates.affiliate_url},
          registration_url = ${updates.registration_url},
          venue_address = ${updates.venue_address},
          hosting_entity = ${updates.hosting_entity},
          contact_email = ${updates.contact_email},
          contact_phone = ${updates.contact_phone},
          event_flyer_url = ${updates.event_flyer_url},
          updated_at = NOW()
        WHERE id = ${id}
      `;
    } else if (type === 'photo') {
      await sql`
        UPDATE photos
        SET
          title = ${updates.title},
          city_name = ${updates.city_name},
          state_name = ${updates.state_name},
          display_order = ${updates.display_order},
          updated_at = NOW()
        WHERE id = ${id}
      `;
    } else if (type === 'webcam') {
      await sql`
        UPDATE webcams
        SET
          title = ${updates.title},
          city_name = ${updates.city_name},
          state_name = ${updates.state_name},
          display_order = ${updates.display_order},
          updated_at = NOW()
        WHERE id = ${id}
      `;
    }
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error: any) {
    console.error('Edit Action Failed:', error);
    return { success: false, error: error.message || 'Database error' };
  }
}

export async function cloneWebcamAction(updates: any) {
  try {
    await sql`
      INSERT INTO webcams (
        title, city_name, state_name, embed_url, image_url, kind, source, display_order, status
      ) VALUES (
        ${updates.title}, ${updates.city_name}, ${updates.state_name}, 
        ${updates.embed_url || null}, ${updates.image_url || null},
        ${updates.kind || 'youtube'}, ${updates.source || 'Admin Clone'}, 
        ${updates.display_order || 1}, 'live'
      )
    `;
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error: any) {
    console.error('Clone Webcam Action Failed:', error);
    return { success: false, error: error.message || 'Database error' };
  }
}

export async function syndicateWebcamToCitiesAction(webcamData: any, citiesList: string[]) {
  try {
    for (const city of citiesList) {
      const trimmed = city.trim();
      if (!trimmed) continue;
      await sql`
        INSERT INTO webcams (
          title, city_name, state_name, embed_url, image_url, kind, source, display_order, status
        ) VALUES (
          ${webcamData.title}, ${trimmed}, ${webcamData.state_name}, 
          ${webcamData.embed_url || null}, ${webcamData.image_url || null},
          ${webcamData.kind || 'youtube'}, ${webcamData.source || 'Syndicated Feed'}, 
          ${webcamData.display_order || 1}, 'live'
        )
      `;
    }
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error: any) {
    console.error('Syndicate Webcam Failed:', error);
    return { success: false, error: error.message || 'Database error' };
  }
}

/** Human-readable summary of a publishEvent() result for admin alerts. */
function describeIntake(r: IntakeResult): string {
  const why = r.reasons.length ? ` (${r.reasons.join(', ')})` : '';
  return `${r.outcome}${why}${r.detail ? `: ${r.detail}` : ''}`;
}

export async function cloneEventAction(updates: any) {
  try {
    // Location = exactly what the admin has in the edit form. No defaults.
    const result = await publishEvent({
      origin: 'admin_curation',
      title: updates.title,
      details: updates.details,
      category: updates.category,
      venue: updates.venue,
      venueAddress: updates.venue_address,
      hostingEntity: updates.hosting_entity,
      startTime: updates.start_time,
      eventDate: updates.event_date,
      location: {
        city: updates.city_name || null,
        region: updates.state_name || null,
        address: updates.venue_address || null,
      },
      source: 'Admin Clone',
      affiliateUrl: updates.affiliate_url,
      registrationUrl: updates.registration_url,
      contactEmail: updates.contact_email,
      contactPhone: updates.contact_phone,
      officialInfoUrl: updates.official_info_url,
      socialUrls: updates.social_urls,
      eventFlyerUrl: updates.event_flyer_url,
    });
    revalidatePath('/admin/curation');
    if (result.outcome === 'rejected' || result.outcome === 'retry') {
      return { success: false, error: `Clone not saved: ${describeIntake(result)}`, outcome: result.outcome, reasons: result.reasons };
    }
    return { success: true, id: result.id, outcome: result.outcome, reasons: result.reasons, message: `Clone ${describeIntake(result)}` };
  } catch (error: any) {
    console.error('Clone Action Failed:', error);
    return { success: false, error: error.message || 'Database error' };
  }
}

export async function clonePhotoAction(updates: any) {
  try {
    await sql`
      INSERT INTO photos (
        title, city_name, state_name, image_url, source, display_order, status, photographer_name, rights_released
      ) VALUES (
        ${updates.title}, ${updates.city_name}, ${updates.state_name}, ${updates.image_url}, 'Admin Clone', ${updates.display_order}, 'approved', 'Admin', true
      )
    `;
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error: any) {
    console.error('Clone Photo Action Failed:', error);
    return { success: false, error: error.message || 'Database error' };
  }
}


export async function trustSourceAction(email: string) {
  try {
    // Add to venue_profiles as trusted source (since it has a contactEmail and isTrustedSource field)
    await sql`
      INSERT INTO venue_profiles (venue_name, city_name, contact_email, is_trusted_source) 
      VALUES (${'Trusted Submitter ' + email}, 'Global', ${email}, true)
      ON CONFLICT (venue_name) DO UPDATE SET is_trusted_source = true, contact_email = ${email}
    `;
    return { success: true };
  } catch (error) {
    console.error('Trust Source Action Failed:', error);
    return { success: false, error: 'Database error' };
  }
}

export async function massReleaseAction(items: any[]) {
  try {
    // We update all ai_approved events to approved in one go
    await sql`UPDATE events SET status = 'approved', updated_at = NOW(), follow_up_sent = false WHERE status = 'ai_approved'`;
    
    // In a real app we would loop and fire SES emails here for each item
    for (const item of items) {
      if (item.email) await sendSesNotification(item.email, item.title);
    }

    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error) {
    console.error('Mass Release Action Failed:', error);
    return { success: false, error: 'Database error' };
  }
}

export async function createFranchiseAction(name: string, email: string, rawLocations: string, eventsUrl?: string, scheduleNotes?: string) {
  try {
    const res = await sql`
      INSERT INTO franchises (name, corporate_email, events_url, schedule_notes)
      VALUES (${name.trim()}, ${email.trim()}, ${eventsUrl?.trim() || null}, ${scheduleNotes?.trim() || null})
      RETURNING id
    `;
    const franchiseId = res.rows[0].id;

    const { locations, skippedLines } = parseFranchiseLocationsInput(rawLocations || '');
    let inserted = 0;
    for (const loc of locations) {
      await sql`
        INSERT INTO franchise_locations
          (franchise_id, store_name, street_address, city_name, state_name, postal_code, country_code, store_url, local_address, is_active)
        VALUES
          (${franchiseId}, ${loc.storeName}, ${loc.streetAddress}, ${loc.cityName}, ${loc.stateName}, ${loc.postalCode}, ${loc.countryCode}, ${loc.storeUrl}, ${loc.localAddress}, TRUE)
      `;
      inserted++;
    }

    // Verify first batch immediately (remaining can be verified via button or cron)
    const verify = inserted > 0 ? await verifyFranchiseLocations(franchiseId, { limit: 100, concurrency: 6 }) : null;
    revalidatePath('/admin/curation');
    return {
      success: true,
      franchiseId,
      inserted,
      skipped: skippedLines.length,
      verified: verify?.verified || 0,
      message: `Created ${name}: ${inserted} store(s) imported (${skippedLines.length} non-address lines skipped${verify ? `, ${verify.verified}/${verify.checked} verified` : ''}).`,
    };
  } catch (err: any) {
    console.error('Create Franchise Failed:', err);
    return { success: false, error: err?.message || 'Database error' };
  }
}

export async function adminOverrideMassPublishAction(eventId: number, franchiseId: number) {
  try {
    const eventRes = await sql`SELECT * FROM events WHERE id = ${eventId}`;
    const originalEvent = eventRes.rows[0];
    if (!originalEvent) throw new Error("Event not found");

    const eventDateStr =
      originalEvent.event_date instanceof Date
        ? originalEvent.event_date.toISOString().slice(0, 10)
        : String(originalEvent.event_date || '').slice(0, 10);

    const enq = await enqueueFranchiseFanout(franchiseId, {
      title: originalEvent.title,
      details: originalEvent.details || '',
      category: originalEvent.category || 'Family Friendly',
      venue: originalEvent.venue,
      hostingEntity: originalEvent.hosting_entity,
      startTime: originalEvent.start_time,
      eventDate: eventDateStr,
      officialInfoUrl: originalEvent.official_info_url,
      registrationUrl: originalEvent.registration_url,
      affiliateUrl: originalEvent.affiliate_url,
      eventFlyerUrl: originalEvent.event_flyer_url,
      contactEmail: originalEvent.contact_email,
      contactPhone: originalEvent.contact_phone,
      socialUrls: originalEvent.social_urls,
      userName: originalEvent.user_name,
      userEmail: originalEvent.user_email,
      userPhone: originalEvent.user_phone,
      seedEventId: eventId,
    });

    if (!enq.ok) {
      return { success: false, error: enq.error };
    }

    await sql`UPDATE events SET status = 'approved', updated_at = NOW() WHERE id = ${eventId}`;
    revalidatePath('/admin/curation');
    return {
      success: true,
      jobId: enq.jobId,
      totalLocations: enq.totalLocations,
      message: `Queued Franchise Fan-Out Job #${enq.jobId} for ${enq.totalLocations} stores. Our 5-minute staggered cron will publish in safe batches of 150 stores (view live progress in the Franchises tab).`,
    };
  } catch (error: any) {
    console.error('Admin Override Failed:', error);
    return { success: false, error: error.message || 'Database error' };
  }
}

export async function createFranchiseFanoutJobAction(franchiseId: number, payload: FranchiseEventPayload) {
  try {
    const enq = await enqueueFranchiseFanout(franchiseId, payload);
    if (!enq.ok) return { success: false, error: enq.error };
    revalidatePath('/admin/curation');
    return {
      success: true,
      jobId: enq.jobId,
      totalLocations: enq.totalLocations,
      message: `Queued Fan-Out Job #${enq.jobId} for ${enq.totalLocations} stores. The 5-minute cron will drain 150 stores per tick automatically.`,
    };
  } catch (error: any) {
    console.error('Create Franchise Fan-Out Job Failed:', error);
    return { success: false, error: error?.message || 'Database error' };
  }
}

export async function runFranchiseFanoutBatchNowAction(jobId?: number) {
  try {
    const res = await processFranchiseFanoutBatch({ batchSize: 100, maxDurationMs: 45_000, jobId });
    revalidatePath('/admin/curation');
    if (res.idle) {
      return { success: true, message: 'No queued fan-out jobs ready to process right now.' };
    }
    return {
      success: !res.error,
      error: res.error,
      message: `Job #${res.jobId} (${res.franchiseName}): processed ${res.processed} stores (${res.published} live, ${res.duplicate} dup, ${res.pending} pending, ${res.rejected} rejected)${res.completed ? ' — COMPLETED!' : ' — more remaining for next cron tick.'}`,
    };
  } catch (error: any) {
    console.error('Run Fan-Out Batch Failed:', error);
    return { success: false, error: error?.message || 'Batch error' };
  }
}

export async function cancelFranchiseFanoutJobAction(jobId: number) {
  try {
    await sql`UPDATE franchise_fanout_jobs SET status = 'cancelled', locked_until = NULL, updated_at = NOW() WHERE id = ${jobId} AND status IN ('queued', 'running')`;
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error: any) {
    console.error('Cancel Fan-Out Job Failed:', error);
    return { success: false, error: error?.message || 'Database error' };
  }
}

export async function verifyFranchiseLocationsAction(franchiseId: number) {
  try {
    const summary = await verifyFranchiseLocations(franchiseId, { limit: 200, concurrency: 6 });
    revalidatePath('/admin/curation');
    return {
      success: true,
      message: `Verified ${summary.verified}/${summary.checked} locations (${summary.failed} failed).`,
      ...summary,
    };
  } catch (error: any) {
    console.error('Verify Franchise Locations Failed:', error);
    return { success: false, error: error?.message || 'Database error' };
  }
}

export async function getFranchiseLocationsAction(franchiseId: number) {
  try {
    const { rows } = await sql`
      SELECT id, store_name, street_address, city_name, state_name, postal_code, country_code,
             local_address, city_slug, location_verified_at, location_verify_error, is_active
      FROM franchise_locations
      WHERE franchise_id = ${franchiseId}
      ORDER BY state_name, city_name, id ASC
    `;
    return { success: true, locations: rows };
  } catch (error: any) {
    console.error('Failed to get franchise locations:', error);
    return { success: false, error: error.message };
  }
}

export async function deleteFranchiseLocationAction(locationId: number) {
  try {
    await sql`DELETE FROM franchise_locations WHERE id = ${locationId}`;
    revalidatePath('/admin/curation');
    return { success: true };
  } catch (error: any) {
    console.error('Failed to delete franchise location:', error);
    return { success: false, error: error.message };
  }
}

export async function appendFranchiseLocationsAction(franchiseId: number, rawLocations: string) {
  try {
    const { locations, skippedLines } = parseFranchiseLocationsInput(rawLocations || '');
    if (locations.length === 0) {
      return { success: false, error: `No valid store street addresses found (${skippedLines.length} lines skipped). Use pipe-delimited, CSV, or 4-line address blocks.` };
    }

    // Load existing normalized street+city keys to avoid inserting duplicate stores
    const existingRes = await sql`
      SELECT street_address, city_name, state_name FROM franchise_locations WHERE franchise_id = ${franchiseId}
    `;
    const existingKeys = new Set(
      existingRes.rows.map(
        (r) => `${String(r.street_address || '').toLowerCase().replace(/[^a-z0-9]/g, '')}|${String(r.city_name || '').toLowerCase().trim()}|${String(r.state_name || '').toLowerCase().trim()}`
      )
    );

    let inserted = 0;
    let duplicates = 0;
    for (const loc of locations) {
      const key = `${loc.streetAddress.toLowerCase().replace(/[^a-z0-9]/g, '')}|${loc.cityName.toLowerCase().trim()}|${(loc.stateName || '').toLowerCase().trim()}`;
      if (existingKeys.has(key)) {
        duplicates++;
        continue;
      }
      existingKeys.add(key);
      await sql`
        INSERT INTO franchise_locations
          (franchise_id, store_name, street_address, city_name, state_name, postal_code, country_code, store_url, local_address, is_active)
        VALUES
          (${franchiseId}, ${loc.storeName}, ${loc.streetAddress}, ${loc.cityName}, ${loc.stateName}, ${loc.postalCode}, ${loc.countryCode}, ${loc.storeUrl}, ${loc.localAddress}, TRUE)
      `;
      inserted++;
    }

    const verify = inserted > 0 ? await verifyFranchiseLocations(franchiseId, { limit: 100, concurrency: 6 }) : null;
    revalidatePath('/admin/curation');
    return {
      success: true,
      inserted,
      duplicates,
      skipped: skippedLines.length,
      message: `Added ${inserted} new store(s) (${duplicates} already existed, ${skippedLines.length} non-address lines skipped${verify ? `, ${verify.verified}/${verify.checked} verified` : ''}).`,
    };
  } catch (error: any) {
    console.error('Failed to append franchise locations:', error);
    return { success: false, error: error.message };
  }
}
