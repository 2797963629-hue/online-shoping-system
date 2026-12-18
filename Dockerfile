# syntax=docker/dockerfile:1
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /build
COPY pom.xml .
COPY src/main/java/ src/main/java/
COPY src/main/resources/static/ src/main/resources/static/
COPY src/main/resources/mappers/ src/main/resources/mappers/
COPY deploy/application.properties src/main/resources/application.properties
COPY src/main/resources/application-capacity.properties src/main/resources/application-capacity.properties
COPY src/test/ src/test/
COPY deploy/maven-ci.xml /build/maven-ci.xml
ARG CI_MAVEN_MIRROR=false
RUN --mount=type=cache,target=/root/.m2 mvn -s maven-ci.xml -B -ntp verify \
    && jar tf target/shopping-lab-*.jar | grep -Fx 'BOOT-INF/classes/application-capacity.properties'

FROM eclipse-temurin:21-jre-jammy
WORKDIR /app
COPY --from=build /build/target/shopping-lab-*.jar /app/shop.jar
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["java","-jar","/app/shop.jar"]
