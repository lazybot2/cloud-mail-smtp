import orm from '../entity/orm';
import perm from '../entity/perm';
import { eq, ne, and, asc } from 'drizzle-orm';
import rolePerm from '../entity/role-perm';
import user from '../entity/user';
import role from '../entity/role';
import { permConst } from '../const/entity-const';
import { t } from '../i18n/i18n'
import KvConst from '../const/kv-const';

const permService = {
	async tree(c) {
		const pList = await orm(c).select().from(perm).where(eq(perm.pid, 0)).orderBy(asc(perm.sort)).all();
		const cList = await orm(c).select().from(perm).where(ne(perm.pid, 0)).orderBy(asc(perm.sort)).all();

		cList.forEach(cItem => {
			cItem.name = t('perms.' + cItem.name)
		})

		pList.forEach(pItem => {
			pItem.name = t('perms.' + pItem.name)
			pItem.children = cList.filter(cItem => cItem.pid === pItem.permId)
		})
		return pList;
	},

	async userPermKeys(c, userId) {
		const cacheKey = KvConst.USER_PERMS + userId;
		const cached = await c.env.kv.get(cacheKey, { type: 'json' });
		// null 表示缓存未命中；空数组 [] 是合法缓存（无权限用户），用于防止缓存穿透。
		if (cached !== null) {
			return cached;
		}

		const userPerms = await orm(c).select({permKey: perm.permKey}).from(user)
			.leftJoin(role, eq(role.roleId,user.type))
			.rightJoin(rolePerm, eq(rolePerm.roleId,role.roleId))
			.leftJoin(perm, eq(rolePerm.permId,perm.permId))
			.where(and(eq(user.userId,userId),eq(perm.type,permConst.type.BUTTON)))
			.all();
		const permKeys = [...new Set(userPerms.map(item => item.permKey))];
		// 随机 TTL（2h ~ 2.5h），避免大量用户缓存同时过期引发雪崩。
		const ttl = 7200 + Math.floor(Math.random() * 1800);
		await c.env.kv.put(cacheKey, JSON.stringify(permKeys), { expirationTtl: ttl });
		return permKeys;
	},

	// 清除单个用户的权限缓存（用户角色变更时调用）。
	async invalidateUserPerm(c, userId) {
		if (!userId) {
			return;
		}
		await c.env.kv.delete(KvConst.USER_PERMS + userId);
	},

	// 清除某角色下所有用户的权限缓存（角色权限变更、删除角色时调用）。
	async invalidateRolePerms(c, roleId) {
		if (!roleId) {
			return;
		}
		const rows = await orm(c).select({ userId: user.userId }).from(user).where(eq(user.type, roleId)).all();
		await Promise.all(rows.map(r => c.env.kv.delete(KvConst.USER_PERMS + r.userId)));
	}
}

export default permService
