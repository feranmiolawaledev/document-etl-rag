import json
import psycopg2
import os
from dotenv import load_dotenv

load_dotenv(".env")
try:
    conn = psycopg2.connect(
        host=os.getenv("DB_HOST", "localhost"),
        port=os.getenv("DB_PORT", "5432"),
        database=os.getenv("DB_NAME", "postgres"),
        user=os.getenv("DB_USER", "postgres"),
        password=os.getenv("DB_PASS", "postgres")
    )
    cur = conn.cursor()
    cur.execute("SELECT node_id, metadata_ FROM data_document_chunks LIMIT 20;")
    rows = cur.fetchall()
    
    print("Found", len(rows), "chunks!")
    for r in rows:
        print(f"ID: {r[0]} | META: {r[1]}")
    cur.close()
    conn.close()
except Exception as e:
    print("DB error:", e)
