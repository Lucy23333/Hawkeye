USE hawkeye_dev;
CREATE TABLE dev_identity (id INT PRIMARY KEY, marker VARCHAR(64) NOT NULL);
INSERT INTO dev_identity VALUES (1, 'hawkeye-local-v1');
