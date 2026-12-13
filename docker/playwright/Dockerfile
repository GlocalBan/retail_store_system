FROM mcr.microsoft.com/playwright/python:v1.56.0-noble@sha256:a7f6cf3ae520c9d670ad956572c13747ed5abdbba5123a01526f873ed1662528
RUN pip install --no-cache-dir playwright==1.56.0
RUN pip install --no-cache-dir 'psycopg[binary]==3.2.13'
USER pwuser
ENTRYPOINT ["python", "-u", "/test.py"]
