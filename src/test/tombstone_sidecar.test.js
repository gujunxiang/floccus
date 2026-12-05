import { Bookmark, Folder, ItemLocation } from '../lib/Tree'
import {
  emptyTombstoneSidecar,
  formatTombstoneSidecar,
  parseTombstoneSidecar,
  recordDeletionsInSidecar,
  resetTombstoneSidecar,
  tombstonesSince,
} from '../lib/TombstoneLog'
import { expect } from './utils'

function tree(...bookmarkTitles) {
  const root = new Folder({ id: 0, title: 'root', location: ItemLocation.SERVER })
  root.children = bookmarkTitles.map((title, index) => new Bookmark({
    id: index + 1,
    title,
    url: `http://${title}.example/`,
    parentId: 0,
    location: ItemLocation.SERVER,
  }))
  return root
}

describe('Tombstone sidecar', function() {
  it('round-trips and filters tombstones by revision', function() {
    let sidecar = emptyTombstoneSidecar()
    sidecar = recordDeletionsInSidecar(sidecar, tree('keep', 'gone'), tree('keep'), true)
    expect(sidecar.seq).to.equal(1)
    expect(tombstonesSince(sidecar, '0')).to.have.length(1)
    expect(tombstonesSince(sidecar, '1')).to.have.length(0)

    const parsed = parseTombstoneSidecar(formatTombstoneSidecar(sidecar))
    expect(parsed).to.deep.equal(sidecar)
  })

  it('cancels a deletion when the item comes back', function() {
    let sidecar = emptyTombstoneSidecar()
    sidecar = recordDeletionsInSidecar(sidecar, tree('phoenix'), tree(), true)
    expect(tombstonesSince(sidecar, '0')).to.have.length(1)

    sidecar = recordDeletionsInSidecar(sidecar, tree(), tree('phoenix'), true)
    expect(tombstonesSince(sidecar, '0')).to.have.length(0)
  })

  it('does not record the removals of an overwrite', function() {
    const sidecar = recordDeletionsInSidecar(
      emptyTombstoneSidecar(),
      tree('shared', 'dropped'),
      tree('shared'),
      false
    )
    expect(sidecar.seq).to.equal(1)
    expect(tombstonesSince(sidecar, '0')).to.have.length(0)
  })

  it('restarts the log after the bookmark file was recreated', function() {
    const old = recordDeletionsInSidecar(emptyTombstoneSidecar(), tree('gone'), tree(), true)
    expect(old.seq).to.equal(1)
    expect(tombstonesSince(old, '0')).to.have.length(1)

    const fresh = resetTombstoneSidecar(old)
    expect(fresh.seq).to.equal(2)
    expect(fresh.tombstones).to.deep.equal([])
    expect(tombstonesSince(fresh, '1')).to.have.length(0)
  })

  it('ignores malformed sidecars', function() {
    expect(parseTombstoneSidecar('{')).to.deep.equal(emptyTombstoneSidecar())
    expect(parseTombstoneSidecar('{"schema":99,"seq":2,"tombstones":[]}'))
      .to.deep.equal(emptyTombstoneSidecar())
    expect(tombstonesSince(emptyTombstoneSidecar(), 'not-a-revision')).to.have.length(0)
  })
})
