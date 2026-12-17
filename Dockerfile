FROM python:3.13-slim-bookworm

WORKDIR /app
COPY index.html style.css game.js levels.js legacy.js challenge.js zoom.js hints.js sync.js ./
COPY assets/meadow.svg assets/title.svg assets/pudding.svg assets/usagi.png ./assets/
COPY server/app.py ./server/

RUN chmod -R a+rX /app && mkdir /data && chown 10001:10001 /data
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["python", "-B", "-u", "server/app.py", "--host", "0.0.0.0", "--port", "8080", "--data-dir", "/data"]
