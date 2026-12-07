import JwtUtils from '../utils/jwt-utils';
import constant from '../const/constant';

const userContext = {
	getUserId(c) {
		return c.get('user').userId;
	},

	getUser(c) {
		return c.get('user');
	},

	getAccountId(c) {
		return c.get('accountId');
	},

	// 旧 token 无此字段，默认按主邮箱处理，避免已签发 token 失效
	getIsPrimary(c) {
		return c.get('isPrimary') !== false;
	},

	async getToken(c) {
		const jwt = c.req.header(constant.TOKEN_HEADER);
		const result = await JwtUtils.verifyToken(c,jwt);
		return result?.token;
	},
};
export default userContext;
