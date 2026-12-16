"""Build a styled multi-sheet workbook from the same projection as the on-screen table."""
from io import BytesIO
import math
import re
from unicodedata import east_asian_width
from fastapi import APIRouter, Response, HTTPException

router = APIRouter(prefix="/api/study")
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
_BAD_XML = re.compile(r"[\x00-\x08\x0b-\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


def _sheet_title(raw, used):
    # Excel limits names to 31 UTF-16 code units including the deduplication suffix.
    raw = re.sub(r"[\x00-\x1f\\/*?:\[\]]", " ", _BAD_XML.sub(" ", str(raw or "")))
    base = raw.strip(" '") or "数据"
    seq = 1
    while True:
        suffix = f" {seq}" if seq > 1 else ""
        stem = base[:31].encode("utf-16-le")[:2*(31-len(suffix))].decode("utf-16-le", "ignore").rstrip(" '")
        name = (stem or "数据") + suffix
        if name.casefold() not in used:
            used.add(name.casefold())
            return name
        seq += 1


def workbook(tables):
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill, Alignment
    from openpyxl.utils import get_column_letter
    from openpyxl.cell import WriteOnlyCell
    from openpyxl.formatting.rule import ColorScaleRule

    if not isinstance(tables, list) or not 0 < len(tables) <= 256:
        raise ValueError("请选择 1 至 256 个工作表")
    validated = []
    for t in tables:
        if not isinstance(t,dict):
            raise ValueError("工作表结构有误")
        rows = t.get("rows")
        if not isinstance(rows,list) or not rows or not all(isinstance(r,list) for r in rows):
            raise ValueError("请核对表格内容")
        cols = max(map(len,rows))
        if not 0 < cols <= 16384 or len(rows)>1048576:
            raise ValueError("表格超出 Excel 单表范围，请缩小选择范围")
        for r in rows:
            if any(v is not None and (not isinstance(v,(str,int,bool,float)) or
                   isinstance(v,float) and not math.isfinite(v) or
                   isinstance(v,str) and (len(v)>32767 or _BAD_XML.search(v))) for v in r):
                raise ValueError("请核对单元格字符和长度")
        validated.append((t,rows,cols))
    out = Workbook(write_only=True)
    out.properties.creator = "BioBank"
    ink = Font(name='Microsoft YaHei', size=10, color='243B48')
    head = Font(name='Microsoft YaHei', size=10, bold=True, color='FFFFFF')
    headfill = PatternFill("solid",fgColor="126353")
    alternate = PatternFill("solid",fgColor="F0F7F6")
    align = Alignment(vertical="center",wrap_text=True)
    used = {"history"}
    for t,rows,cols in validated:
        ws=out.create_sheet(_sheet_title(t.get("name"), used))
        ws.sheet_view.showGridLines=False
        ws.freeze_panes="B2" if cols>1 else "A2"
        ws.sheet_properties.pageSetUpPr.fitToPage=True
        ws.page_setup.orientation="landscape"
        ws.page_setup.fitToWidth=1
        ws.page_setup.fitToHeight=0
        ws.print_title_rows="1:1"
        ws.auto_filter.ref=f"A1:{get_column_letter(cols)}{len(rows)}"
        ws.row_dimensions[1].height=34
        ws.sheet_format.defaultRowHeight=21
        ws.sheet_properties.tabColor='188373'
        for col in range(cols):
            letter=get_column_letter(col+1)
            length=max((sum(2 if east_asian_width(c) in "FW" else 1 for c in str(r[col])[:64])
                        for r in rows[:160] if col<len(r) and r[col] is not None),default=6)
            ws.column_dimensions[letter].width=min(52,max(11,length+4))
            if len(rows)>2 and col<len(rows[0]) and '得分率' in str(rows[0][col]):
                ws.conditional_formatting.add(f"{letter}2:{letter}{len(rows)}",
                    ColorScaleRule(start_type='min',start_color='FCE2C8',end_type='max',end_color='B8E7D8'))
        for ri,row in enumerate(rows):
            cells=[]
            for value in row:
                # Excel rounds numeric identifiers after 15 digits. Preserve all digits as text.
                if type(value) is int and abs(value) >= 10**15:
                    value=str(value)
                c=WriteOnlyCell(ws,value=value)
                if isinstance(value,str):
                    # Formula-like text stays an ordinary inline string without an extra apostrophe.
                    c.data_type="s"
                elif isinstance(value,float) and not value.is_integer():
                    c.number_format='0.00##'
                c.font=head if ri==0 else ink
                if not ri:
                    c.fill=headfill
                    c.alignment=align
                elif ri%2==0:
                    c.fill=alternate
                cells.append(c)
            ws.append(cells)
    result=BytesIO()
    out.save(result)
    return result.getvalue()


@router.post("/workbook")
def export_workbook(payload:dict):
    try:
        return Response(workbook(payload.get('tables')), media_type=XLSX,
                        headers={"Cache-Control": "private, no-store"})
    except ValueError as exc:
        raise HTTPException(422,str(exc)) from exc
