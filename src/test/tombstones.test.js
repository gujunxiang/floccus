/* global globalThis */
import './node-shims/indexeddb.js'
import httpNode from 'isomorphic-git/http/node'
import Account from '../lib/Account'
import Controller from '../lib/Controller'
import { setGitHttpClient } from '../lib/adapters/Git'
import XbelSerializer from '../lib/serializers/Xbel'
import { Bookmark, Folder, ItemLocation } from '../lib/Tree'
import { clearLocalResource, createTestLocalRoot, expect } from './utils'
import { createFileSnapshotHarness, FAKE_FILE_SNAPSHOT_TYPE } from './file-snapshot-harness'
import { createGitHttpServer } from './git-http-server'

// See file_snapshot_harness.test.js: LightningFS' Web Locks mutex keeps the
// test process alive long after the suite has finished.
Object.defineProperty(globalThis.navigator, 'locks', {
  value: undefined,
  configurable: true,
})

function titles(tree) {
  return tree.children.map((child) => child.title).sort()
}

function walk(tree, visit) {
  for (const child of tree.children) {
    visit(child)
    if (child instanceof Folder) {
      walk(child, visit)
    }
  }
}

async function localTitles(client) {
  return titles(await client.localTree())
}

async function localBookmarkByTitle(client, title) {
  const tree = await client.localTree()
  let found = null
  walk(tree, (item) => {
    if (!found && item instanceof Bookmark && item.title === title) {
      found = item
    }
  })
  return found
}

async function localBookmarksWithUrl(client, url) {
  const tree = await client.localTree()
  const found = []
  walk(tree, (item) => {
    if (item instanceof Bookmark && item.url === url) {
      found.push(item)
    }
  })
  return found
}

function serverTitles(harness) {
  return titles(harness.serverTree())
}

function gitData(server) {
  return {
    type: 'git',
    url: server.url,
    branch: 'main',
    username: 'floccus',
    password: 'floccus',
    bookmark_file: 'bookmarks.xbel',
    bookmark_file_type: 'xbel',
    includeCredentials: false,
    allowRedirects: false,
    allowNetwork: false,
  }
}

async function createGitAccount(server) {
  const account = await Account.create({ ...gitData(server), ...(await createTestLocalRoot()) })
  await account.init()
  return account
}

async function gitLocalTitles(account) {
  return titles(await (await account.getResource()).getBookmarksTree(true))
}

async function gitServerTitles(server) {
  return titles(XbelSerializer.deserializeFile(await server.git(['show', 'main:bookmarks.xbel'])).tree)
}

async function createLocalBookmark(account, title) {
  const resource = await account.getResource()
  const root = await resource.getBookmarksTree(true)
  return resource.createBookmark(new Bookmark({
    title,
    url: `http://${title}.example/`,
    parentId: root.id,
    location: ItemLocation.LOCAL,
  }))
}

async function removeLocalBookmark(account, title) {
  const resource = await account.getResource()
  const tree = await resource.getBookmarksTree(true)
  let bookmark = null
  walk(tree, (item) => {
    if (!bookmark && item instanceof Bookmark && item.title === title) {
      bookmark = item
    }
  })
  await resource.removeBookmark(bookmark)
}

async function syncOk(account) {
  await account.sync()
  if (account.getData().error) {
    throw new Error('Sync failed: ' + account.getData().error)
  }
}

describe('Explicit deletions from the server history', function() {
  this.timeout(180000)
  this.slow(20000)

  before(async function() {
    (await Controller.getSingleton()).setEnabled(false)
  })
  after(async function() {
    (await Controller.getSingleton()).setEnabled(true)
  })

  describe('fake file-snapshot backend', function() {
    let harness

    beforeEach(async function() {
      harness = await createFileSnapshotHarness()
    })
    afterEach(async function() {
      if (harness) {
        await harness.dispose()
        harness = null
      }
    })

    it('honors a deletion on a client whose cache was reset', async function() {
      const { A, B } = harness.clients
      await A.createBookmark('keep', 'http://keep.example/', await A.rootId())
      await A.createBookmark('gone', 'http://gone.example/', await A.rootId())
      await harness.sync('A', 'B')
      expect(B.account.getData().lastServerRevision).to.be.a('string')

      await A.removeBookmark((await localBookmarkByTitle(A, 'gone')).id)
      await harness.sync('A')
      expect(serverTitles(harness)).to.deep.equal(['keep'])

      await B.account.reset()
      const previousRevision = B.account.getData().lastServerRevision
      await syncOk(B.account)

      expect(await localTitles(B)).to.deep.equal(['keep'])
      expect(serverTitles(harness)).to.deep.equal(['keep'])
      expect(B.account.getData().lastServerRevision).to.not.equal(previousRevision)
      await harness.sync('A', 'B')
      expect(await localTitles(B)).to.deep.equal(['keep'])
    })

    it('does not resurrect the children of a deleted folder', async function() {
      const { A, B } = harness.clients
      const rootId = await A.rootId()
      const folderId = await A.createFolder('folder', rootId)
      await A.createBookmark('inside', 'http://inside.example/', folderId)
      await A.createBookmark('outside', 'http://outside.example/', rootId)
      await harness.sync('A', 'B')

      await A.removeFolder(folderId)
      await harness.sync('A')
      expect(serverTitles(harness)).to.deep.equal(['outside'])

      await B.account.reset()
      await syncOk(B.account)
      expect(await localTitles(B)).to.deep.equal(['outside'])
      expect(await localBookmarkByTitle(B, 'inside')).to.not.be.ok
      expect(serverTitles(harness)).to.deep.equal(['outside'])
    })

    it('keeps a bookmark that was deleted and re-added', async function() {
      const { A, B } = harness.clients
      const rootId = await A.rootId()
      await A.createBookmark('phoenix', 'http://phoenix.example/', rootId)
      await harness.sync('A', 'B')

      await A.removeBookmark((await localBookmarkByTitle(A, 'phoenix')).id)
      await harness.sync('A')
      await A.createBookmark('phoenix', 'http://phoenix.example/', rootId)
      await harness.sync('A')

      await B.account.reset()
      await syncOk(B.account)
      expect(await localBookmarksWithUrl(B, 'http://phoenix.example/')).to.have.length(1)
      expect(serverTitles(harness)).to.deep.equal(['phoenix'])
    })

    it('keeps a local edit over a remote deletion and republishes it', async function() {
      const { A, B } = harness.clients
      const rootId = await A.rootId()
      await A.createBookmark('stale', 'http://stale.example/', rootId)
      await harness.sync('A', 'B')

      await A.removeBookmark((await localBookmarkByTitle(A, 'stale')).id)
      await harness.sync('A')
      expect(serverTitles(harness)).to.deep.equal([])

      // B edits its copy after the last successful sync and only then loses
      // its cache and mappings. The remote deletion predates that edit.
      const stale = await localBookmarkByTitle(B, 'stale')
      await (await B.getResource()).updateBookmark(new Bookmark({
        id: stale.id,
        parentId: stale.parentId,
        title: 'locally edited',
        url: stale.url,
        tags: stale.tags,
        location: ItemLocation.LOCAL,
      }))
      await B.account.reset()
      await syncOk(B.account)

      expect(await localTitles(B)).to.deep.equal(['locally edited'])
      expect(serverTitles(harness)).to.deep.equal(['locally edited'])
    })

    it('does not record the removals of a one-way overwrite', async function() {
      const { A, B } = harness.clients
      const rootId = await A.rootId()
      await A.createBookmark('shared', 'http://shared.example/', rootId)
      await A.createBookmark('dropped', 'http://dropped.example/', rootId)
      await harness.sync('A', 'B')

      await A.removeBookmark((await localBookmarkByTitle(A, 'dropped')).id)
      await A.account.sync('overwrite')
      expect(A.account.getData().error).to.not.be.ok
      expect(harness.server.history.some((entry) => !entry.recordsDeletions)).to.be.true

      await B.account.reset()
      await syncOk(B.account)
      expect(await localTitles(B)).to.deep.equal(['dropped', 'shared'])
      expect(serverTitles(harness)).to.deep.equal(['dropped', 'shared'])
    })

    it('forgets the recorded revision when the bookmark file changes', async function() {
      const { A, B } = harness.clients
      await A.createBookmark('keep', 'http://keep.example/', await A.rootId())
      await harness.sync('A', 'B')
      expect(B.account.getData().lastServerRevision).to.be.a('string')

      await B.account.setData({ bookmark_file: 'other.xbel' })
      expect(B.account.getData().lastServerRevision).to.not.be.ok
      expect(B.account.getData().syncedItemIdentities).to.not.be.ok
    })

    it('syncs a profile without a recorded revision', async function() {
      const { A } = harness.clients
      await A.createBookmark('existing', 'http://existing.example/', await A.rootId())
      await harness.sync('A')

      const fresh = await Account.create({
        ...(await createTestLocalRoot()),
        type: FAKE_FILE_SNAPSHOT_TYPE,
        snapshotId: harness.server.snapshotId,
        clientLabel: 'C',
      })
      try {
        await fresh.init()
        expect(fresh.getData().lastServerRevision).to.not.be.ok
        await syncOk(fresh)
        expect(titles(await (await fresh.getResource()).getBookmarksTree(true))).to.deep.equal(['existing'])
      } finally {
        await clearLocalResource(fresh)
        await fresh.delete()
      }
    })
  })

  describe('git smart-HTTP backend', function() {
    let server
    let accounts

    before(function() {
      setGitHttpClient(httpNode)
    })
    after(function() {
      setGitHttpClient(null)
    })
    beforeEach(async function() {
      server = await createGitHttpServer()
      accounts = []
    })
    afterEach(async function() {
      for (const account of accounts) {
        await clearLocalResource(account)
        await account.delete()
      }
      if (server) {
        await server.close()
        server = null
      }
    })

    async function twoSyncedClients(...bookmarkTitles) {
      const A = await createGitAccount(server)
      const B = await createGitAccount(server)
      accounts.push(A, B)
      for (const title of bookmarkTitles) {
        await createLocalBookmark(A, title)
      }
      await syncOk(A)
      await syncOk(B)
      expect(await gitLocalTitles(B)).to.deep.equal(bookmarkTitles.slice().sort())
      return { A, B }
    }

    it('honors a deletion after the client lost its cache', async function() {
      const { A, B } = await twoSyncedClients('keep', 'gone')
      await removeLocalBookmark(A, 'gone')
      await syncOk(A)
      expect(await gitServerTitles(server)).to.deep.equal(['keep'])

      await B.reset()
      const previousRevision = B.getData().lastServerRevision
      await syncOk(B)
      expect(await gitLocalTitles(B)).to.deep.equal(['keep'])
      expect(await gitServerTitles(server)).to.deep.equal(['keep'])
      expect(B.getData().lastServerRevision).to.not.equal(previousRevision)
    })

    it('does not tombstone the removals of an overwrite sync', async function() {
      const { A, B } = await twoSyncedClients('shared', 'dropped')
      await removeLocalBookmark(A, 'dropped')
      await A.sync('overwrite')
      expect(A.getData().error).to.not.be.ok

      expect(await server.git(['log', '--format=%B', '-1', 'main']))
        .to.contain('Floccus-records-deletions: false')
      await B.reset()
      await syncOk(B)
      expect(await gitLocalTitles(B)).to.deep.equal(['dropped', 'shared'])
    })
  })
})
