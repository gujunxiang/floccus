import { Folder, TItemLocation } from './Tree'
import { ITombstone } from './interfaces/Resource'
import { deletedBetween, tombstoneKey, withoutPresentItems } from './Tombstones'

export const TOMBSTONE_SIDECAR_SCHEMA = 1

export interface ISidecarTombstone extends ITombstone {
  /** The sidecar revision in which this deletion was recorded */
  seq: number
}

/**
 * The deletion memory a file backend keeps next to its bookmark file.
 *
 * XBEL and HTML have nowhere to record a deletion that an external editor is
 * guaranteed to preserve. A sidecar does, and unlike the bookmark file it is
 * written only by floccus. The data file remains the source of truth for
 * content; the sidecar only answers "what did a floccus client delete, and
 * when".
 *
 * `seq` is the opaque revision Account stores as `lastServerRevision`. It is
 * deliberately independent of ETags and of the data file's content hash: a
 * client that was offline only needs a monotonic point in the deletion log,
 * not an identity for the whole file.
 */
export interface ITombstoneSidecar {
  schema: typeof TOMBSTONE_SIDECAR_SCHEMA
  seq: number
  tombstones: ISidecarTombstone[]
}

export function emptyTombstoneSidecar(): ITombstoneSidecar {
  return { schema: TOMBSTONE_SIDECAR_SCHEMA, seq: 0, tombstones: [] }
}

/**
 * Start a new deletion log after a data file was recreated.
 *
 * The old tombstones describe items that were removed from a file that no
 * longer exists; replaying them against the new file would delete unrelated
 * items. Keep the sequence monotonic so a client still holding the old
 * revision does not ask for the old entries again.
 */
export function resetTombstoneSidecar(sidecar: ITombstoneSidecar): ITombstoneSidecar {
  if (!sidecar.seq) {
    return emptyTombstoneSidecar()
  }
  return { schema: TOMBSTONE_SIDECAR_SCHEMA, seq: sidecar.seq + 1, tombstones: [] }
}

/**
 * Read a sidecar, treating an unknown or malformed one as empty.
 *
 * A corrupt deletion log must never stop a sync: the cost of ignoring it is
 * the old behaviour (a deletion may be undone by a cache-less client), while
 * throwing would leave the user unable to sync until they delete the sidecar
 * by hand.
 */
export function parseTombstoneSidecar(text: string | null | undefined): ITombstoneSidecar {
  if (!text) {
    return emptyTombstoneSidecar()
  }
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    return emptyTombstoneSidecar()
  }
  if (
    !parsed ||
    parsed.schema !== TOMBSTONE_SIDECAR_SCHEMA ||
    !Number.isInteger(parsed.seq) ||
    parsed.seq < 0 ||
    !Array.isArray(parsed.tombstones)
  ) {
    return emptyTombstoneSidecar()
  }
  const tombstones: ISidecarTombstone[] = []
  for (const entry of parsed.tombstones) {
    if (
      !entry ||
      (entry.type !== 'bookmark' && entry.type !== 'folder') ||
      !Array.isArray(entry.parentPath) ||
      !Number.isInteger(entry.seq) ||
      entry.seq < 0 ||
      entry.seq > parsed.seq
    ) {
      continue
    }
    tombstones.push({
      type: entry.type,
      ...(entry.id !== undefined && entry.id !== null ? { id: entry.id } : {}),
      ...(typeof entry.url === 'string' ? { url: entry.url } : {}),
      ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
      parentPath: entry.parentPath.filter((part) => typeof part === 'string'),
      seq: entry.seq,
    })
  }
  return { schema: TOMBSTONE_SIDECAR_SCHEMA, seq: parsed.seq, tombstones }
}

export function formatTombstoneSidecar(sidecar: ITombstoneSidecar): string {
  return JSON.stringify(sidecar)
}

/** The deletions recorded after `revision`; an unreadable revision means none */
export function tombstonesSince(sidecar: ITombstoneSidecar, revision: string): ITombstone[] {
  const seq = Number(revision)
  if (!Number.isInteger(seq) || seq < 0) {
    return []
  }
  return sidecar.tombstones
    .filter((entry) => entry.seq > seq)
    .map((entry) => {
      const tombstone = { ...entry }
      delete tombstone.seq
      return tombstone
    })
}

/**
 * Append the deletions of one committed server plan to a sidecar.
 *
 * `before` is the server tree as this sync read it, `after` the tree it
 * committed. A data file overwrite (`recordsDeletions` false) contributes no
 * tombstones: those removals mirror the local tree, they were not deletions
 * anyone asked for. Any tombstone for an item that is present in `after` is
 * dropped, so deleting and re-adding an item cancels the old deletion.
 */
export function recordDeletionsInSidecar<L extends TItemLocation>(
  sidecar: ITombstoneSidecar,
  before: Folder<L>,
  after: Folder<L>,
  recordsDeletions: boolean
): ITombstoneSidecar {
  const seq = sidecar.seq + 1
  const entries = new Map<string, ISidecarTombstone>()
  for (const tombstone of sidecar.tombstones) {
    entries.set(tombstoneKey(tombstone), tombstone)
  }
  if (recordsDeletions) {
    for (const tombstone of deletedBetween(before, after)) {
      const entry = { ...tombstone, seq }
      entries.set(tombstoneKey(tombstone), entry)
    }
  }
  const current = withoutPresentItems([...entries.values()], after)
  return {
    schema: TOMBSTONE_SIDECAR_SCHEMA,
    seq,
    tombstones: current as ISidecarTombstone[],
  }
}
