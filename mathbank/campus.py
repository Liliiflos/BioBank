"""Local teaching workspace and read-only score sheet decoding."""
from contextlib import closing
import csv
from datetime import date, datetime
from decimal import Decimal
from io import BytesIO, StringIO
import sqlite3
from urllib.parse import urlsplit
from zipfile import ZipFile

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import JSONResponse
from mathbank import roster, scores, study_exports, study_backup

def _cell(value, fmt=''):
    if value is None:
        return ''
    if isinstance(value, (date, datetime)):
        return value.strftime('%Y-%m-%d')
    if isinstance(value, float) and not value.is_integer():
        number = Decimal(str(value))
        clean = scores.clean_score_decimal(number)
        if clean != number:
            if clean != clean.to_integral_value():
                return format(clean, 'f').rstrip('0')
            value = int(clean)
    if isinstance(value, (int, float)) and int(value) == value:
        value = int(value)
        if fmt and set(fmt) == {'0'}:
            return str(value).zfill(min(64, len(fmt)))
    return str(value).strip()

def _rows(rows):
    out = []
    numbers = []
    for number, row in enumerate(rows, 1):
        if len(row) > 2048 or len(out) >= 30000:
            raise ValueError('表格超出单次导入范围')
        while row and not row[-1]:
            row.pop()
        if row:
            out.append(row)
            numbers.append(number)
    return out, numbers


def _xls_sheet(data, page, encoding=None):
    """BIFF 5 scanners sometimes omit CODEPAGE, so xlrd reads Chinese as Latin-1."""
    import xlrd
    wb = xlrd.open_workbook(file_contents=data, on_demand=True, formatting_info=True,
                            encoding_override=encoding, logfile=StringIO())
    try:
        sheets = wb.sheet_names()
        ws = wb.sheet_by_index(page)

        def val(c):
            xf = wb.xf_list[c.xf_index]
            return _cell(c.value, getattr(wb.format_map.get(xf.format_key), 'format_str', ''))

        rows, numbers = _rows([val(c) for c in ws.row(i)] for i in range(ws.nrows))
        retry = wb.biff_version < 80 and (wb.codepage is None or wb.codepage == 1252)
        return sheets, rows, numbers, retry
    finally:
        wb.release_resources()


def _xls(data, page):
    sheets, rows, numbers, retry = _xls_sheet(data, page)
    if retry:
        # Pick the alternate decoding only on positive header evidence;
        # accented names in Western spreadsheets stay in their original codepage.
        labels = {'考号', '学号', '准考证号', '姓名', '学生姓名', '考生姓名', '总成绩', '总分', '班级'}
        def known(values):
            return max((len(labels.intersection(row)) for row in values[:30]), default=0)

        if not known(rows):
            try:
                titles, corrected, corrected_numbers, _ = _xls_sheet(data, page, 'gb18030')
            except UnicodeError:
                pass
            else:
                if known(corrected):
                    return titles, corrected, corrected_numbers
    return sheets, rows, numbers


def decode(data, page=0):
    source = BytesIO(data)
    if data.startswith(b'PK'):
        from openpyxl import load_workbook
        with ZipFile(source) as z:
            if sum(i.file_size for i in z.infolist()) > 256 * 1024**2:
                raise ValueError('工作簿过大，请按工作表分批导入')
        source.seek(0)
        wb = load_workbook(source, read_only=True, data_only=True, keep_links=False)
        try:
            sheets = [s.title for s in wb.worksheets]
            ws = wb.worksheets[page]
            if (ws.max_column or 0) > 2048 or (ws.max_row or 0) > 100000:
                raise ValueError('工作表范围过大，请清理空列和空行')
            rows, numbers = _rows([_cell(c.value, c.number_format) for c in row] for row in ws.iter_rows())
        finally:
            wb.close()
    elif data.startswith(b'\xd0\xcf\x11\xe0'):
        sheets, rows, numbers = _xls(data, page)
    else:
        sheets = ['成绩表']
        try:
            text = data.decode('utf-16' if data.startswith((b'\xff\xfe', b'\xfe\xff')) else 'utf-8-sig')
        except UnicodeDecodeError:
            text = data.decode('gb18030')
        if '\x00' in text or text.lstrip().startswith('<'):
            raise ValueError('请选择 Excel 工作簿、CSV 或制表符文本')
        sep = max(('\t', ',', ';', '，'), key=lambda s: text[:4096].count(s))
        rows, numbers = _rows([v.strip() for v in row] for row in csv.reader(StringIO(text), delimiter=sep))
    return dict(sheets=sheets, rows=rows, rowNumbers=numbers)

def register(app: FastAPI):
    with closing(sqlite3.connect(roster.DB, timeout=10)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        roster.ensure_schema(db)
        scores.ensure_schema(db)
        study_backup.ensure_schema(db)
    app.include_router(roster.router)
    app.include_router(scores.router)
    from . import rescoring
    app.include_router(rescoring.router)
    app.include_router(study_exports.router)
    app.include_router(study_backup.router)

    @app.post('/api/results/decode-sheet')
    def decode_sheet(file: UploadFile = File(...), page: int = 0):
        try:
            if page < 0:
                raise ValueError('工作表序号有误')
            return decode(file.file.read(), page)
        except ValueError as exc:
            raise HTTPException(400, str(exc) if type(exc) is ValueError else '请检查文件编码') from exc
        except Exception as exc:
            raise HTTPException(400, '工作表读取失败，请核对文件格式或粘贴成绩') from exc

    @app.middleware("http")
    async def local_teaching_data(request, call_next):
        if request.url.path.startswith(('/api/results', '/api/roster', '/api/study')):
            origin = request.headers.get('origin')
            if request.url.hostname not in ('127.0.0.1','localhost','::1','testserver') or (
                origin and urlsplit(origin).netloc != request.url.netloc
            ) or request.headers.get('sec-fetch-site') == 'cross-site':
                return JSONResponse({'detail':'教学档案仅供本机使用'}, status_code=403)
            res = await call_next(request)
            res.headers['Cache-Control'] = 'private, no-store'
            return res
        return await call_next(request)
