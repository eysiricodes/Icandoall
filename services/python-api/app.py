from flask import Flask, jsonify, request, send_file, after_this_request
import os
import re
import tempfile
from pdf2docx import Converter

app = Flask(__name__)

@app.get('/ping')
def ping():
    return jsonify({"ok": True, "message": "pong"})

@app.post('/convert')
def convert():
    if 'file' not in request.files:
        return jsonify({"ok": False, "error": "Missing file"}), 400

    file = request.files['file']
    tool = (request.form.get('tool') or '').strip().lower()
    if tool and tool not in {"pdf-to-word", "pdf2docx"}:
        return jsonify({"ok": False, "error": "Unsupported tool"}), 400

    filename = file.filename or "upload.pdf"
    name_root, ext = os.path.splitext(filename)
    mime = (file.mimetype or "").lower()
    if ext.lower() != ".pdf" and mime not in {"application/pdf", "application/x-pdf"}:
        return jsonify({"ok": False, "error": "Only PDF files are supported"}), 400

    safe_root = re.sub(r"[^a-zA-Z0-9._-]", "_", name_root) or "converted"
    temp_dir = tempfile.mkdtemp()
    pdf_path = os.path.join(temp_dir, "input.pdf")
    docx_path = os.path.join(temp_dir, f"{safe_root}.docx")

    file.save(pdf_path)
    converter = Converter(pdf_path)
    try:
        converter.convert(docx_path, start=0, end=None)
    finally:
        converter.close()

    @after_this_request
    def cleanup(response):
        try:
            os.remove(pdf_path)
        except OSError:
            pass
        try:
            os.remove(docx_path)
        except OSError:
            pass
        try:
            os.rmdir(temp_dir)
        except OSError:
            pass
        return response

    return send_file(
        docx_path,
        mimetype="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        as_attachment=True,
        download_name=f"{safe_root}.docx"
    )

if __name__ == '__main__':
    import os
    app.run(host='0.0.0.0', port=int(os.environ.get('PORT', 5000)))
