import request from 'supertest';
import { createTestApp, TestApp } from './helpers/app';
import { resetState } from './helpers/db';
import { createAdmin, createUser } from './helpers/auth';

const payload = (overrides: Record<string, unknown> = {}) => ({
  name: 'Green Feeds Ltd',
  email: 'sales@greenfeeds.test',
  type: 'manufacturer',
  city: 'Ikeja',
  state: 'Lagos',
  ...overrides,
});

describe('Suppliers (e2e)', () => {
  let t: TestApp;
  const http = () => t.app.getHttpServer();

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await resetState(t.app);
  });

  const adminWith = (actions: string[]) =>
    createAdmin(t.app, {
      role: `suppliers-${actions.join('-') || 'none'}`,
      permissions: [{ resource: 'suppliers', actions }],
    });
  const seed = async (admin: { auth: Record<string, string> }, n: number) => {
    for (let i = 0; i < n; i += 1) {
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(
          payload({
            name: `Supplier ${i}`,
            email: `s${i}@example.test`,
            type: i % 2 ? 'distributor' : 'manufacturer',
          }),
        )
        .expect(201);
    }
  };

  describe('permissions', () => {
    it('rejects anonymous, customer and unprivileged admin on every route', async () => {
      const user = await createUser(t.app);
      const noPerm = await createAdmin(t.app, {
        role: 'orders-only',
        permissions: [{ resource: 'orders', actions: ['read'] }],
      });
      const id = '00000000-0000-4000-8000-000000000000';
      const calls = [
        () => request(http()).get('/suppliers'),
        () => request(http()).get('/suppliers/stats'),
        () => request(http()).get(`/suppliers/${id}`),
        () => request(http()).post('/suppliers').send(payload()),
        () => request(http()).patch(`/suppliers/${id}`).send({ name: 'x' }),
        () => request(http()).delete(`/suppliers/${id}`),
      ];
      for (const call of calls) {
        await call().expect(401);
        await call().set(user.auth).expect(401);
        await call().set(noPerm.auth).expect(403);
      }
    });

    it('requires the matching action per route', async () => {
      const none = await adminWith(['read']);
      const full = await adminWith(['create', 'read', 'update', 'delete']);
      const created = await request(http())
        .post('/suppliers')
        .set(full.auth)
        .send(payload())
        .expect(201);
      const id = created.body.id;

      const noRead = await adminWith(['create', 'update', 'delete']);
      await request(http()).get('/suppliers').set(noRead.auth).expect(403);
      await request(http())
        .get('/suppliers/stats')
        .set(noRead.auth)
        .expect(403);
      await request(http())
        .get(`/suppliers/${id}`)
        .set(noRead.auth)
        .expect(403);

      await request(http())
        .post('/suppliers')
        .set(none.auth)
        .send(payload({ email: 'other@example.test' }))
        .expect(403);
      await request(http())
        .patch(`/suppliers/${id}`)
        .set(none.auth)
        .send({ name: 'x' })
        .expect(403);
      await request(http())
        .delete(`/suppliers/${id}`)
        .set(none.auth)
        .expect(403);

      await request(http()).get('/suppliers').set(none.auth).expect(200);
      await request(http()).get('/suppliers/stats').set(none.auth).expect(200);
      await request(http()).get(`/suppliers/${id}`).set(none.auth).expect(200);
    });

    it('lets manage on suppliers do everything', async () => {
      const manager = await adminWith(['manage']);
      const res = await request(http())
        .post('/suppliers')
        .set(manager.auth)
        .send(payload())
        .expect(201);
      await request(http())
        .delete(`/suppliers/${res.body.id}`)
        .set(manager.auth)
        .expect(204);
    });
  });

  describe('POST /suppliers', () => {
    it('creates a pending supplier with a normalised email', async () => {
      const admin = await createAdmin(t.app);
      const res = await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload({ email: '  Sales@GreenFeeds.TEST ', phone: '0801' }))
        .expect(201);
      expect(res.body).toMatchObject({
        name: 'Green Feeds Ltd',
        email: 'sales@greenfeeds.test',
        phone: '0801',
        type: 'manufacturer',
        status: 'pending',
        city: 'Ikeja',
        state: 'Lagos',
      });
      expect(res.body.id).toEqual(expect.any(String));
    });

    it.each([
      ['missing name', { name: undefined }],
      ['empty name', { name: '   ' }],
      ['invalid email', { email: 'not-an-email' }],
      ['unknown type', { type: 'retailer' }],
      ['unknown status', { status: 'banned' }],
      ['unknown field', { rating: 5 }],
    ])('rejects %s', async (_label, overrides) => {
      const admin = await createAdmin(t.app);
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload(overrides))
        .expect(400);
    });

    it('rejects a duplicate email regardless of case', async () => {
      const admin = await createAdmin(t.app);
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload({ name: 'Other', email: 'SALES@greenfeeds.test' }))
        .expect(409);
    });

    it('allows the email again after the supplier is deleted', async () => {
      const admin = await createAdmin(t.app);
      const first = await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
      await request(http())
        .delete(`/suppliers/${first.body.id}`)
        .set(admin.auth)
        .expect(204);
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
    });
  });

  describe('GET /suppliers', () => {
    it('paginates and returns the real total', async () => {
      const admin = await createAdmin(t.app);
      await seed(admin, 5);
      const res = await request(http())
        .get('/suppliers')
        .query({ page: 2, limit: 2 })
        .set(admin.auth)
        .expect(200);
      expect(res.body).toMatchObject({ total: 5, page: 2, limit: 2 });
      expect(res.body.data).toHaveLength(2);
      const last = await request(http())
        .get('/suppliers')
        .query({ page: 3, limit: 2 })
        .set(admin.auth)
        .expect(200);
      expect(last.body.data).toHaveLength(1);
    });

    it('defaults to page 1 and 10 per page and caps the limit', async () => {
      const admin = await createAdmin(t.app);
      const res = await request(http())
        .get('/suppliers')
        .set(admin.auth)
        .expect(200);
      expect(res.body).toEqual({ data: [], total: 0, page: 1, limit: 10 });
      await request(http())
        .get('/suppliers')
        .query({ limit: 101 })
        .set(admin.auth)
        .expect(400);
    });

    it('searches name, email and location', async () => {
      const admin = await createAdmin(t.app);
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload({ name: 'Alpha Vets', email: 'a@alpha.test' }))
        .expect(201);
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(
          payload({
            name: 'Beta Agro',
            email: 'b@beta.test',
            city: 'Kano',
            state: 'Kano',
          }),
        )
        .expect(201);
      const search = async (term: string) =>
        (
          await request(http())
            .get('/suppliers')
            .query({ search: term })
            .set(admin.auth)
            .expect(200)
        ).body;
      expect((await search('alpha')).total).toBe(1);
      expect((await search('b@beta')).data[0].name).toBe('Beta Agro');
      expect((await search('kano')).data[0].name).toBe('Beta Agro');
      expect((await search('zzz')).total).toBe(0);
      // LIKE wildcards are matched literally.
      expect((await search('%')).total).toBe(0);
    });

    it('filters by type and status', async () => {
      const admin = await createAdmin(t.app);
      await seed(admin, 4);
      const list = await request(http())
        .get('/suppliers')
        .query({ type: 'distributor' })
        .set(admin.auth)
        .expect(200);
      expect(list.body.total).toBe(2);
      const first = list.body.data[0];
      await request(http())
        .patch(`/suppliers/${first.id}`)
        .set(admin.auth)
        .send({ status: 'active' })
        .expect(200);
      const active = await request(http())
        .get('/suppliers')
        .query({ type: 'distributor', status: 'active' })
        .set(admin.auth)
        .expect(200);
      expect(active.body.total).toBe(1);
      await request(http())
        .get('/suppliers')
        .query({ type: 'retailer' })
        .set(admin.auth)
        .expect(400);
    });
  });

  describe('GET /suppliers/stats', () => {
    it('counts every supplier, not just one page', async () => {
      const admin = await createAdmin(t.app);
      await seed(admin, 30);
      const all = await request(http())
        .get('/suppliers')
        .query({ limit: 100 })
        .set(admin.auth)
        .expect(200);
      const [a, b, c] = all.body.data;
      for (const [s, status] of [
        [a, 'active'],
        [b, 'suspended'],
        [c, 'verified'],
      ] as const) {
        await request(http())
          .patch(`/suppliers/${s.id}`)
          .set(admin.auth)
          .send({ status })
          .expect(200);
      }
      const deleted = all.body.data[3];
      await request(http())
        .delete(`/suppliers/${deleted.id}`)
        .set(admin.auth)
        .expect(204);

      const res = await request(http())
        .get('/suppliers/stats')
        .set(admin.auth)
        .expect(200);
      const remaining = all.body.data
        .slice(0, 3)
        .concat(all.body.data.slice(4));
      const count = (fn: (s: any) => boolean) => remaining.filter(fn).length;
      expect(res.body).toEqual({
        total: 29,
        active: 1,
        manufacturers: count((s) => s.type === 'manufacturer'),
        distributors: count((s) => s.type === 'distributor'),
        pending: 26,
        suspended: 1,
      });
    });

    it('returns zeros when there are no suppliers', async () => {
      const admin = await createAdmin(t.app);
      const res = await request(http())
        .get('/suppliers/stats')
        .set(admin.auth)
        .expect(200);
      expect(res.body).toEqual({
        total: 0,
        active: 0,
        manufacturers: 0,
        distributors: 0,
        pending: 0,
        suspended: 0,
      });
    });
  });

  describe('GET, PATCH and DELETE /suppliers/:id', () => {
    it('gets one supplier, 404s on unknown ids and 400s on bad ids', async () => {
      const admin = await createAdmin(t.app);
      const created = await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
      const res = await request(http())
        .get(`/suppliers/${created.body.id}`)
        .set(admin.auth)
        .expect(200);
      expect(res.body.email).toBe('sales@greenfeeds.test');
      await request(http())
        .get('/suppliers/00000000-0000-4000-8000-000000000000')
        .set(admin.auth)
        .expect(404);
      await request(http())
        .get('/suppliers/not-a-uuid')
        .set(admin.auth)
        .expect(400);
    });

    it('updates fields and status', async () => {
      const admin = await createAdmin(t.app);
      const created = await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
      const res = await request(http())
        .patch(`/suppliers/${created.body.id}`)
        .set(admin.auth)
        .send({ name: 'Renamed', status: 'verified', type: 'distributor' })
        .expect(200);
      expect(res.body).toMatchObject({
        name: 'Renamed',
        status: 'verified',
        type: 'distributor',
        email: 'sales@greenfeeds.test',
      });
    });

    it('blocks changing the email to one already in use, but not to its own', async () => {
      const admin = await createAdmin(t.app);
      const a = await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
      await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload({ name: 'B', email: 'b@example.test' }))
        .expect(201);
      await request(http())
        .patch(`/suppliers/${a.body.id}`)
        .set(admin.auth)
        .send({ email: 'B@example.test' })
        .expect(409);
      await request(http())
        .patch(`/suppliers/${a.body.id}`)
        .set(admin.auth)
        .send({ email: 'SALES@greenfeeds.test' })
        .expect(200);
    });

    it('rejects invalid updates and unknown ids', async () => {
      const admin = await createAdmin(t.app);
      const created = await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
      await request(http())
        .patch(`/suppliers/${created.body.id}`)
        .set(admin.auth)
        .send({ status: 'banned' })
        .expect(400);
      await request(http())
        .patch('/suppliers/00000000-0000-4000-8000-000000000000')
        .set(admin.auth)
        .send({ name: 'x' })
        .expect(404);
    });

    it('soft-deletes: gone from the API but kept in the table', async () => {
      const admin = await createAdmin(t.app);
      const created = await request(http())
        .post('/suppliers')
        .set(admin.auth)
        .send(payload())
        .expect(201);
      await request(http())
        .delete(`/suppliers/${created.body.id}`)
        .set(admin.auth)
        .expect(204);
      await request(http())
        .get(`/suppliers/${created.body.id}`)
        .set(admin.auth)
        .expect(404);
      await request(http())
        .delete(`/suppliers/${created.body.id}`)
        .set(admin.auth)
        .expect(404);
      const [row] = await t.dataSource.query(
        `SELECT "deletedAt" FROM supplier WHERE id = $1`,
        [created.body.id],
      );
      expect(row.deletedAt).not.toBeNull();
    });
  });
});
