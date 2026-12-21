import {bilingualHints} from '../shared/bilingual-search.mjs';
import {useLocale} from './i18n';
import './local-search.css';

export default function LocalSearchOptions({query,mixed,onChange}:{query:string;mixed:boolean;onChange:(next:boolean)=>void}) {
  const {t}=useLocale();
  if (!query.trim() || /^https?:\/\//i.test(query.trim())) return null;
  const hints=bilingualHints(query.slice(0,300));
  return <div className="local-search-options">
    <label><input type="checkbox" checked={mixed} onChange={e=>onChange(e.target.checked)}/>{t('本地中英混搜','Bilingual local search')}</label>
    {mixed && !!hints.length && <span>{hints.slice(0,5).join('　·　')}{hints.length>5?' …':''}</span>}
  </div>;
}
