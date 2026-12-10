import http from '@/axios/index.js';

export function blacklistList(params) {
    return http.get('/blacklist/list', {params: {...params}})
}

export function blacklistDelete(ids) {
    return http.delete('/blacklist/delete?ids=' + ids)
}
