import {ArrowUpRight} from "lucide-react";
import type {ReactNode} from "react";
import {useLocale} from "./i18n";
import {sourceFigureLabel, type FigureReading} from "./reading-figures";
import type {Figure} from "./types";
import "./figure-readouts.css";

export default function FigureReadouts({figure, rows, onPage, children}: {
  figure: Figure; rows: FigureReading[]; onPage?: (page:number)=>void; children:ReactNode
}) {
  const {locale,t}=useLocale();
  const source=sourceFigureLabel(figure,locale);
  return <section className="figure-readouts" aria-label={t("图表读数与出处","Readings and source")}>
    <header>
      <strong>{t("读数与原图","Values and original figure")}</strong>
      <button type="button" className="readout-page" disabled={!onPage} onClick={()=>onPage?.(figure.page)}>
        {source} <ArrowUpRight size={14} aria-hidden="true"/>
      </button>
    </header>
    <div className="readout-layout">
      <div className="readout-original">{children}</div>
      <div className="readout-data">
        <table aria-label={source}>
          <thead><tr><th scope="col">{t("指标","Metric")}</th><th scope="col">{t("条件","Condition")}</th><th scope="col">{t("读数","Value")}</th></tr></thead>
          <tbody>{rows.map((row,i)=><tr key={i}><th scope="row">{row.metric}</th><td>{row.condition}</td><td>{row.value}</td></tr>)}</tbody>
        </table>
        <small>{t("读数来自解读，请对照原图核查单位和刻度。","Values come from the reading. Check units and scales against the original.")}</small>
      </div>
    </div>
  </section>;
}
