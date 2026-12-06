/**
 * List an event's photos — screen 3 of design §3.
 *
 * Returns metadata plus a presigned URL per photo. The browser fetches image
 * bytes from storage directly; this handler never touches them.
 *
 * Sorted by `coalesce(captured_at, uploaded_at)`. Both halves of that are known
 * to be imperfect — six phones disagree about the time, and iOS Safari strips
 * EXIF on upload so web-contributed photos may have no capture time at all
 * (design §8). v1 accepts it.
 */

import { ago } from '@parea/cards';
import { schema, visiblePhotos } from '@parea/core';
import { and, countDistinct, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';

import { decide, findEventById, guard, toResponse } from '@/access';
import { avatarUrl } from '@/accounts';
import { coverSrc } from '@/cards';
import { contributorKey, contributorsOf } from '@/contributors';
import { tagsForPhotos } from '@/photoTags';
import { coverFirst } from '@/cover';
import { getDb } from '@/db';
import { hostingFor } from '@/hosts';
import { invitedTo, mayListMembers, membersOf, rosterFrom, visibleMembers } from '@/members';
import { messagesFor } from '@/messages';
import { findGroup, rollGroupSummary } from '@/groups';
import { hasDerivatives, imageSources, imageSrc, imageSrcSet, photosWithCard } from '@/images';
import { viewerContext } from '@/moderation';
import { reactionLines, reactionsForPhotos } from '@/photoReactions';
import { currentAccountActorId, currentActorId, requesterFor } from '@/session';

export const runtime = 'nodejs';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(request.url);
  /*
   * The native app says so, and is sent only the image URLs it draws.
   *
   * Asked for rather than inferred from fetch-metadata headers: the web page
   * reads this same route, and a browser that sends no metadata (Safari before
   * 16.4) would otherwise lose its `srcset` and draw soft tiles. A build that
   * does not ask gets everything, as it always has.
   */
  const forApp = url.searchParams.get('for') === 'app';

  const db = getDb();
  const event = await findEventById(db, id);
  if (!event) return NextResponse.json({ error: 'not_found' }, { status: 404 });

  const requester = await requesterFor(id, {
    linkToken: url.searchParams.get('t') ?? undefined,
    code: url.searchParams.get('c') ?? undefined,
  });

  try {
    await guard(db, event, 'view', requester);
  } catch (err) {
    return toResponse(err);
  }

  const rows = coverFirst(
    await db
      .select()
      .from(schema.photos)
      // One shared predicate for deleted / removed / hidden / blocked — see
      // @parea/core's visibility module for why those are four states.
      .where(visiblePhotos(event.id, await viewerContext(db, await currentActorId())))
      // A stack: the latest addition first, and within it the last one picked.
      // See `addedSeq`.
      .orderBy(desc(schema.photos.addedSeq)),
    // And the cover ahead of all of them — see `coverFirst`.
    event.coverPhotoId,
  );

  const viewerId = await currentActorId();
  const photoIds = rows.map((row) => row.id);

  /*
   * Everything this screen needs, asked for at once.
   *
   * This route used to `await` eighteen things one after another, each of them
   * a round trip to a database in another region. Measured from a developer
   * machine against the hosted one, a single trivial query — `select ... limit
   * 1` — takes about 100ms, and essentially all of that is the network rather
   * than the query. Eighteen of those in series is most of two seconds before
   * a byte is rendered, which is the "pages are slow" people were reporting.
   *
   * None of these eleven needs any of the others: they all take the event and
   * the viewer, both of which are known by now. Run together they cost about
   * what the slowest one costs, and the connection pool holds ten, so this is
   * roughly two waves rather than eleven.
   *
   * What is deliberately *not* in here: `waiting`, which needs `canAdminister`
   * to have come back first and is skipped entirely for everybody else, and
   * the photo URLs, which need `hasCard` and `reactions`. Those two stay where
   * they are.
   */
  const [
    hasCard,
    reactions,
    tags,
    people,
    pendingRows,
    messages,
    spokenRows,
    adminDecision,
    group,
    members,
    invited,
    contributeDecision,
    uploadDecision,
    accountActorId,
    kept,
    unseenRows,
    reacted,
  ] = await Promise.all([
    // Asked once for the page rather than per row — see `photosWithCard`.
    photosWithCard(db, photoIds),
    // And the reactions, for the same reason: an album is a column of every
    // picture in the event, and a query per row grows with it.
    reactionsForPhotos(db, photoIds, viewerId),
    // And who is in them, for the third time the same reason: one query for
    // the page, not one per row.
    tagsForPhotos(db, event.id, photoIds, viewerId),
    // The contribution count is a recruiting device, not a statistic: "6
    // people, 88 photos" is what gets the seventh person to add theirs
    // (design §2). Kept as a number as well as a list.
    contributorsOf(db, event.id, rows, viewerId),
    /*
     * Uploaded and not through the deriver yet — everybody's, not this tab's.
     *
     * Counted rather than taken from `rows`, because a photo mid-ingest is not
     * in `rows`: `visiblePhotos` returns what can be looked at, and this is the
     * number for the thing that cannot be looked at yet. Deliberately not
     * filtered by uploader — "12 arriving" is about the event filling up, and
     * whose they are is not knowable until they land anyway.
     */
    db
      .select({ n: countDistinct(schema.photos.id) })
      .from(schema.photos)
      .where(
        and(
          eq(schema.photos.eventId, event.id),
          eq(schema.photos.status, 'pending'),
          isNull(schema.photos.deletedAt),
          // Only photos whose bytes have landed and are being processed. A row
          // reserved for an upload that never came is not arriving, and counting
          // it left "4 arriving" on an album for a day after a failed upload.
          isNotNull(schema.photos.bytesAt),
        ),
      ),
    // Folded into the feed rather than given its own timer. The event page
    // already polls this endpoint while anything is in flight; a second poller
    // for the thread would be a second schedule to reason about and twice the
    // requests from a tab somebody left open.
    messagesFor(db, event.id, viewerId, (actorId) => contributorKey(event.id, actorId)),
    /*
     * The share details, for everybody who can already see the event.
     *
     * A widening, and worth being explicit about: until now the link lived on
     * the manage page, so only the creator and a group admin could pass it on.
     * Participation deliberately is not a credential — somebody who opened a
     * link once and lost it could not let anybody else in — and handing the
     * link to every viewer means anybody who can see the event can now invite.
     * `joins_open` is still the switch that decides whether a link admits
     * anyone at all.
     */
    db
      .select({ words: schema.codes.words })
      .from(schema.codes)
      .where(and(eq(schema.codes.eventId, event.id), isNull(schema.codes.releasedAt))),
    decide(db, event, 'administer', requester),
    event.groupId ? findGroup(db, event.groupId) : Promise.resolve(null),
    /*
     * Everybody in the event, for the faces in the head and the Members tab.
     *
     * `event.createdBy` is handed over rather than looked up again: without it
     * `membersOf` reads the event a second time purely to find out which row
     * is the host, and this route has held that answer since its first query.
     */
    membersOf(db, event.id, event.createdBy),
    /*
     * And the people asked who have not arrived, for the People tab.
     *
     * `invitedTo` rather than `rosterFor`, which would fetch the members all
     * over again — the same query being made on the line above. The two lists
     * are assembled below, with no database in it.
     */
    invitedTo(db, event.id),
    // `contribute` and an account, matching what the POST actually enforces.
    // Not `viewerId != null`, which is true for a guest — the composer would
    // have been drawn for somebody the server was always going to refuse.
    decide(db, event, 'contribute', requester),
    /*
     * And the same question about photographs, which is no longer the same
     * answer: `upload` is `contribute` plus the album's own setting about who
     * may add. Asked here so that both clients draw the add button from the
     * server's decision rather than each re-deriving it from the policy — the
     * rule that makes "two clients, one protocol" mean the decision is taken
     * once.
     */
    decide(db, event, 'upload', requester),
    currentAccountActorId(),
    /*
     * Which of these this viewer kept, asked once for the page.
     *
     * A set of ids rather than a flag joined onto every row: the answer is
     * "which of these" and most albums have none, so the empty case costs an
     * empty set rather than a column of `false` the width of the event.
     *
     * Private by construction — scoped to `viewerId`, and there is no shape
     * in this response that could carry somebody else's. See
     * `photo_favourite`, which is a table of its own so that a read of the
     * reactions can never accidentally publish one.
     */
    viewerId && photoIds.length > 0
      ? db
          .select({ photoId: schema.photoFavourites.photoId })
          .from(schema.photoFavourites)
          .where(
            and(
              eq(schema.photoFavourites.actorId, viewerId),
              inArray(schema.photoFavourites.photoId, photoIds),
            ),
          )
      : Promise.resolve([] as { photoId: string }[]),
    /*
     * Which photographs have something on them this viewer has not seen.
     *
     * "Since I last opened this album's conversation", which is the one
     * marker there is — `event_thread_read` holds a moment per person per
     * album, and comments on photographs live in that same thread. So a
     * picture is unseen when somebody *else* has commented on it or reacted
     * to it since then.
     *
     * Somebody else's, because a mark that lights up on your own comment
     * teaches people the ring means nothing. And no marker at all means
     * everything counts, which is right: a person who has never opened the
     * conversation has seen none of it.
     *
     * One query rather than two passes, and raw because it is a union over
     * two tables that agree on nothing but a photo id.
     */
    viewerId && photoIds.length > 0
      ? db.execute(sql`
          with mark as (
            select read_at from "event_thread_read"
            where event_id = ${event.id} and actor_id = ${viewerId}
          )
          select distinct pid from (
            select m.photo_id as pid
              from "event_message" m
             where m.event_id = ${event.id}
               and m.photo_id is not null
               and m.deleted_at is null
               and m.author_actor_id <> ${viewerId}
               and m.created_at > coalesce((select read_at from mark), 'epoch'::timestamptz)
            union
            select r.photo_id as pid
              from "photo_reaction" r
              join "photo" p on p.id = r.photo_id
             where p.event_id = ${event.id}
               and r.actor_id <> ${viewerId}
               and r.created_at > coalesce((select read_at from mark), 'epoch'::timestamptz)
          ) t
        `)
      : Promise.resolve({ rows: [] as { pid: string }[] }),
    /*
     * The reactions, as lines for the thread rather than pills for a photo.
     *
     * A reaction is a thing somebody did in this album at a moment, and the
     * conversation is where the album's moments are read in order. Left off
     * it, the thread says five people were quiet on an evening they were not.
     */
    reactionLines(db, event.id, viewerId, (actorId) => contributorKey(event.id, actorId))
  ]);
  const showMembers = mayListMembers(contributeDecision.allow, accountActorId);

  // See the note on the read: a set, because the question is membership.
  /*
   * See the note on the read: a set, because the question is membership.
   *
   * No `?? []` here, and that matters. There was one, and it was covering a
   * stray second comma in the array above — `[a, , b]` is an elided element,
   * so `kept` destructured to a hole, the query landed in a slot nothing
   * read, and every photograph came back unkept while the query ran on every
   * load and was thrown away. TypeScript said `kept` was possibly undefined,
   * which was the hole speaking; the fallback silenced it rather than
   * answering it.
   */
  const keptIds = new Set(kept.map((row) => row.photoId));
  // `db.execute` answers differently across drivers; both shapes are an array.
  const unseenIds = new Set(
    (((unseenRows as any)?.rows ?? unseenRows ?? []) as { pid: string }[]).map((r) => r.pid),
  );

  const contributors = people.length;
  const arriving = pendingRows[0]?.n ?? 0;
  const [spoken] = spokenRows;
  const canAdminister = adminDecision.allow;

  const photos = await Promise.all(
    rows.map(async (photo) => ({
      id: photo.id,
      width: photo.width,
      height: photo.height,
      mime: photo.mime,
      byteSize: photo.byteSize,
      takenAt: (photo.capturedAt ?? photo.uploadedAt).toISOString(),
      /*
       * When it arrived, which is not when it was taken.
       *
       * `takenAt` above falls back to this one, so for most photographs the two
       * agree — a phone that uploads the same evening. They diverge exactly
       * where the difference is worth having: somebody adding last summer's
       * pictures to an album tonight. "Taken in July" says what it is; "added
       * today" says it is new to you, and the album's grid wants the second.
       */
      addedAt: photo.uploadedAt.toISOString(),
      /*
       * Who the uploader says is in it.
       *
       * By the same opaque per-event key a contributor gets, for a reason that
       * matters more here than there: this one is about somebody's face, and an
       * actor id would make "who is in this photograph" a fact that follows
       * them out of the album.
       */
      tags: tags.get(photo.id) ?? [],
      // Surfaced so the client can offer "remove" only where it will work.
      mine: viewerId != null && photo.uploaderId === viewerId,
      // Which contributor chip this photo belongs to. A per-event digest, not
      // an actor id — see `contributors.ts`.
      by: photo.uploaderId ? contributorKey(event.id, photo.uploaderId) : null,
      // A 320px thumbnail rather than a multi-megabyte original: a 200-photo
      // grid of originals is ~800MB of pointless transfer.
      src: await imageSrc(photo, hasDerivatives(photo) ? 'thumb' : 'orig', event.capEpoch),
      /*
       * The same tile at 640, for a client that picks its own size.
       *
       * The browser gets this through `srcSet` below and has done since `card`
       * was added. The native client has no `srcset` — it hands one URL to one
       * image view — so it was rendering the 320 into a tile that is a third
       * of a phone's width: about 130 points, which is 390 device pixels on
       * every 3× iPhone. A 320px JPEG encoded at quality 72 and then scaled
       * *up* by a fifth is the blur people were seeing in their albums.
       *
       * Null before the deriver has been round, which is the same condition
       * `srcSet` already tests for; the client falls back to `src` and gets
       * what it used to get.
       */
      card: hasCard.has(photo.id)
        ? await imageSrc(photo, 'card', event.capEpoch)
        : null,
      /*
       * And the 1280, for a client that draws one photograph per row.
       *
       * The native album is a single full-width column rather than a grid of
       * thirds, so a tile is the whole width of the screen — about 393 points,
       * which is 1179 device pixels on a 3× phone. The 640 that is right for a
       * third of a row would be scaled up by nearly a fifth again to fill one,
       * which is the same mistake the 320 was making before `card` existed.
       *
       * Still not `full`: that is 2560 and an archive rendition, and a column
       * of them is tens of megabytes to scroll past a screen of photographs
       * nobody has tapped yet.
       */
      grid: hasDerivatives(photo)
        ? await imageSrc(photo, 'grid', event.capEpoch)
        : null,
      /*
       * Two sizes, so the browser can pick one that matches the slot.
       *
       * `src` stays the 320 for anything that ignores `srcset`, and for a
       * photograph still mid-ingest, which has no derivatives to choose
       * between.
       */
      //
      // Left out for the app, which hands one URL to one image view and has
      // no `srcset`: these are eight of the thirteen URLs signed per
      // photograph, and in a large roll they were most of the response.
      ...(forApp
        ? {}
        : {
            srcSet: await imageSrcSet(photo, event.capEpoch, 'jpeg', hasCard.has(photo.id)),
            srcSetAvif: await imageSrcSet(photo, event.capEpoch, 'avif', hasCard.has(photo.id)),
            // The same thumbnail in every encoding that exists, best first, so
            // the browser can take the AVIF if it can decode one (§11). Empty
            // before ingest, in which case `src` is the original and there is
            // no choice.
            sources: await imageSources(photo, 'thumb', event.capEpoch),
          }),
      full: await imageSrc(photo, hasDerivatives(photo) ? 'full' : 'orig', event.capEpoch),
      // What the camera produced, untouched apart from the metadata strip.
      // The native client saves these to the camera roll: "everyone gets the
      // full collection at full quality" is the product's headline, and the
      // 2560px `full` above is a lightbox rendition, not the photo. The web
      // has no use for it — its terminal action is the zip.
      original: await imageSrc(photo, 'orig', event.capEpoch),
      /*
       * Emoji to the people who chose it, and whether the viewer is one.
       *
       * Empty for a photograph nobody has reacted to, which is most of them —
       * the client draws no row of pills rather than an empty one.
       */
      reactions: reactions.get(photo.id) ?? [],
      /*
       * Whether this viewer kept it, and nobody else's answer.
       *
       * Flat false for a guest, which is honest rather than hidden: keeping
       * needs an account, so somebody without one has kept nothing and the
       * star in the viewer is a thing they are offered rather than a state
       * they are in.
       */
      favourite: keptIds.has(photo.id),
      /*
       * Something somebody else added since this viewer last opened the
       * conversation. False for a guest, who has no marker and no ring.
       */
      unseen: unseenIds.has(photo.id),
    })),
  );


  /*
   * People waiting on this host, for the badge on the settings menu.
   *
   * Only computed for somebody who can actually answer them — for everybody
   * else it is zero, not because the number is secret but because a count of
   * decisions you cannot make is a notification about somebody else's job.
   */
  /*
   * The second wave, and it is one wave rather than three.
   *
   * All three of these needed an answer from the first: the two counts need
   * `canAdminister`, and where this reader stands with the hosts needs
   * `accountActorId`. None of them needs any of the others, so they go
   * together — the same reasoning as the eleven above, applied to the
   * leftovers rather than abandoned for them.
   */
  /*
   * The second wave, and it is one wave rather than three.
   *
   * All three of these needed an answer from the first: the two counts need
   * `canAdminister`, and where this reader stands with the hosts needs
   * `accountActorId`. None of them needs any of the others, so they go
   * together — the same reasoning as the eleven above, applied to the
   * leftovers rather than abandoned for them.
   */
  const [waitingRows, hostWaitingRows, hosting, groupSummary] = await Promise.all([
    canAdminister
      ? db
          .select({ n: countDistinct(schema.eventAccessRequests.id) })
          .from(schema.eventAccessRequests)
          .where(
            and(
              eq(schema.eventAccessRequests.eventId, event.id),
              eq(schema.eventAccessRequests.status, 'open'),
            ),
          )
      : Promise.resolve([{ n: 0 }]),
    /*
     * And the people already inside asking to be able to add.
     *
     * Counted into the same badge, because it is the same sentence from the
     * host's side: somebody is waiting on a decision only you can make. Two
     * badges over one `⋯` would be two things to learn for a distinction that
     * does not change what they do next — open the manage screen, where the
     * two queues are separate lists.
     */
    canAdminister
      ? db
          .select({ n: countDistinct(schema.eventHostRequests.id) })
          .from(schema.eventHostRequests)
          .where(
            and(
              eq(schema.eventHostRequests.eventId, event.id),
              eq(schema.eventHostRequests.status, 'open'),
            ),
          )
      : Promise.resolve([{ n: 0 }]),
    /*
     * Where this reader stands with the album's set of hosts.
     *
     * The same helper `/event/[id]` calls to draw the first frame — a notice
     * that appears or disappears between the server render and this response
     * is the page contradicting itself while somebody watches.
     */
    hostingFor(db, event, accountActorId, contributeDecision.allow),
    // The group's header on the roll's settings sheet, in the same response so
    // it draws with the sheet rather than a beat after it.
    group ? rollGroupSummary(db, group, accountActorId) : Promise.resolve(null),
  ]);

  /*
   * People waiting on this host, for the badge on the settings menu.
   *
   * Only computed for somebody who can actually answer them — for everybody
   * else it is zero, not because the number is secret but because a count of
   * decisions you cannot make is a notification about somebody else's job.
   */
  const waiting = (waitingRows[0]?.n ?? 0) + (hostWaitingRows[0]?.n ?? 0);

  return NextResponse.json({
    event: {
      id: event.id,
      name: event.name,
      contributePolicy: event.contributePolicy,
      canAdminister,
      /*
       * Where this reader stands in the roll, for the one control that depends
       * on it: Leave. The creator cannot leave — they delete — and somebody
       * only looking through a public link has nothing to leave, so a menu
       * that offered it to either would be a button that could only fail.
       */
      membership:
        viewerId === null
          ? 'none'
          : event.createdBy === viewerId
            ? 'creator'
            : members.some((member) => member.actorId === viewerId)
              ? 'member'
              : 'none',
      waiting,
      groupId: event.groupId,
      groupName: group?.name ?? null,
      group: groupSummary,
      caption: event.caption,
      startsAt: event.startsAt?.toISOString() ?? null,
      linkToken: event.linkToken,
      code: spoken?.words ?? null,
      // What the link actually does, so the share panel can say — and, on the
      // app, so the one who made it can change it. It used to claim "anybody
      // with this can open the event and add their photos" on every event,
      // which is false of a private one and false again once joins are closed
      // — and it is the sentence somebody reads immediately before sending the
      // link to six people.
      accessPolicy: event.accessPolicy,
      joinsOpen: event.joinsOpen,
      place: event.place,
      /*
       * The cover as it stands, presigned for an hour like everywhere else.
       *
       * Here so a client can *show* what the event currently leads with rather
       * than only offer to change it. The web has this on the manage screen,
       * where the picture sits above the two buttons; mobile had the buttons
       * and no picture, which left "Event cover" meaning "there may or may not
       * be one, press to find out".
       *
       * Null covers two different things on purpose — no cover set, and a
       * cover whose object has gone — and both want the same answer from a
       * client: draw the empty state and offer to choose one.
       */
      coverUrl: await coverSrc(event.coverKey),
      /*
       * What the cover was cut from, and where the window sat on it.
       *
       * So that "change the cover" opens on the picture it is currently made
       * of, framed as it was left, rather than on an empty camera roll. Both
       * are null for a cover set before this was recorded and for one chosen
       * off the camera roll — and a client reads either as "start from the
       * album's own photographs", which is the right answer to both.
       *
       * An id rather than a URL, because the client already holds every
       * photograph in this response: it is a key into `photos` below, and
       * presigning a second copy of one of them would be a second capability
       * granted for a picture already granted.
       *
       * Sent to everybody rather than only to whoever can change it, on the
       * same reasoning as `coverUrl` directly above: it is one id and three
       * numbers, and a field that appears and disappears depending on who is
       * asking is a second thing to get wrong.
       */
      coverPhotoId: event.coverPhotoId,
      coverFraming:
        event.coverX === null || event.coverY === null
          ? null
          : { x: event.coverX, y: event.coverY, zoom: event.coverZoom ?? 1 },
      /*
       * Worded here rather than in the browser.
       *
       * It is a relative time, and the head is rendered on the server before
       * it is hydrated in the client: two clocks, one of which is somebody's
       * laptop. A minute's disagreement between them is "59 min ago" against
       * "1 hr ago", which React resolves by throwing the tree away. The client
       * re-reads this string every time it polls, so it stays honest.
       */
      added: ago(event.lastActiveAt, new Date()),
    },
    contributors,
    people,
    // Only for signed-in participants — see `mayListMembers`.
    members: visibleMembers(members, showMembers),
    roster: showMembers ? rosterFrom(members, invited, photoCounts(rows)) : [],
    /*
     * One conversation, in one order.
     *
     * Merged here rather than handed over as two lists, because the ordering
     * is the whole point of a thread and two lists interleaved on the phone
     * is the ordering decided twice — once here for messages and again there
     * for everything. A reaction carries `emoji` and no body; that is what
     * makes it a reaction, and the thread draws it as a line rather than as a
     * message with nothing in it.
     */
    messages: [
      ...messages,
      ...(await Promise.all(
        reacted.map(async (line) => ({
        id: line.id,
        body: '',
        emoji: line.emoji,
        createdAt: line.createdAt.toISOString(),
        edited: false,
        deleted: false,
        author: {
          key: line.author.key,
          name: line.author.name,
          mine: line.author.mine,
          // Signed the same way a message's is — see `messagesFor`.
          avatarUrl: await avatarUrl(line.author.avatarKey),
        },
        photoId: line.photoId,
        reactions: [],
        })),
      )),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    canPost: contributeDecision.allow && accountActorId != null,
    /*
     * Whether *this* person may add photographs, which is a different question
     * from whether they may speak — see the note beside the decision above.
     * Both clients drew their add button off `uploadsOpen`, which answered a
     * question about the album rather than about the reader: on a host-only
     * album that would have offered the button to everybody and refused it at
     * the server.
     */
    canAdd: uploadDecision.allow && accountActorId != null,
    /*
     * The album's set of hosts, from this reader's point of view.
     *
     * Beside `canAdd` rather than inside it: `canAdd` answers "draw the add
     * button", and this answers "and if not, is there something to do about
     * it". Keeping them apart is what stops a client inferring one from the
     * other and getting the `creator` case wrong.
     */
    hosting,
    arriving,
    count: photos.length,
    photos,
  });
}

/**
 * Whose photographs these are, counted once.
 *
 * By actor id rather than by the per-event contributor key: the roster is a
 * list of people the viewer can already see in the Members list, so it is
 * keyed by who they are. The key exists for the *photo* feed, where an
 * uploader id must not cross the boundary — see `contributors.ts`.
 */
function photoCounts(rows: { uploaderId: string | null }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!row.uploaderId) continue;
    counts.set(row.uploaderId, (counts.get(row.uploaderId) ?? 0) + 1);
  }
  return counts;
}
