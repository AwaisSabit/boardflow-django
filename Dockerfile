FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

RUN python manage.py collectstatic --noinput

EXPOSE 8000

# Daphne serves both HTTP and WebSockets. Run migrations first:
#   docker compose run --rm web python manage.py migrate
CMD ["daphne", "-b", "0.0.0.0", "-p", "8000", "config.asgi:application"]
